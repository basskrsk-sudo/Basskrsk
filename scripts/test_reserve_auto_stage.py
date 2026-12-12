import copy
import datetime as dt
import pathlib
import tempfile
import unittest
from reserve_auto_stage import (staged_rule,staged_matches,references,exact_live,publish_request,
    LIVE_TAG,STAGE_NAME,STAGE_PURPOSE,STAGE_PAYLOAD,LIVE_PAYLOAD,DESC_PREFIX,MEMORY,FID,TRIGGER_ID,FOLDER,RUNTIME)
from reserve_auto_stage_guard import NAME as OLD_NAME,PURPOSE as OLD_PURPOSE,rule as old_rule
from reserve_auto_prepare import proposal,digest
from reserve_manual_deploy import extend,OLD,NEW,EXT,ANY,TAG as MANUAL_TAG

CALLER="b"*20
ID="c"*20
CRON="0 0 14 12 ? 2026"
def old():
    return {"id":TRIGGER_ID,"name":OLD_NAME,"folderId":FOLDER,"status":"PAUSED","labels":{"project":"hvostmarket","purpose":OLD_PURPOSE},"rule":old_rule(FID,CALLER,CRON)}
def new(status="PAUSED"):
    return {"id":ID,"name":STAGE_NAME,"folderId":FOLDER,"status":status,"labels":{"project":"hvostmarket","purpose":STAGE_PURPOSE},"rule":staged_rule(FID,CALLER,CRON)}
def candidate():
    return {"id":"d"*20,"functionId":FID,"status":"ACTIVE","description":DESC_PREFIX+"a"*40,"runtime":"nodejs22","entrypoint":"index.handler","serviceAccountId":RUNTIME,
      "resources":{"memory":MEMORY},"executionTimeout":"60s","environment":{"RESERVE_MANUAL_ROUTER":"1","RESERVE_AUTO_ROUTER":"1","RESERVE_AUTO_TRIGGER_ID":ID,"EMERGENCY_ENABLED":"0","EMERGENCY_EXPECT_TEST":"1"}}
class Tests(unittest.TestCase):
    def test_bounded_payload_is_not_live_and_unknown_timer_rejected(self):
        t=new()
        self.assertNotEqual(STAGE_PAYLOAD,LIVE_PAYLOAD)
        self.assertTrue(staged_matches(t,FID,CALLER,ID))
        self.assertFalse(staged_matches(new("ACTIVE"),FID,CALLER,ID))
        self.assertTrue(staged_matches(new("ACTIVE"),FID,CALLER,ID,paused=False))
        for k,v in [("cronExpression","* * * * ? *"),("payload",LIVE_PAYLOAD)]:
            x=copy.deepcopy(t);x["rule"]["timer"][k]=v
            self.assertFalse(staged_matches(x,FID,CALLER,ID,paused=False))
        for k,v in [("functionId","z"*20),("functionTag","$latest"),("serviceAccountId","z"*20),("deadLetterQueue",{"queueId":"queue"})]:
            x=copy.deepcopy(t);x["rule"]["timer"]["invokeFunction"][k]=v
            self.assertFalse(staged_matches(x,FID,CALLER,ID))
        with self.assertRaises(SystemExit):staged_rule(FID,CALLER,"* * * * ? *")
    def test_only_one_known_old_and_one_bounded_stage(self):
        self.assertIsNone(references([old()],CALLER)[1])
        self.assertEqual(references([old(),new()],CALLER)[1]["id"],ID)
        for rows in ([new()],[old(),new(),new()],[old(),new("ACTIVE")],[old(),{"id":"z"*20,"name":"foreign","rule":{"target":FID}}]):
            with self.assertRaises(SystemExit):references(rows,CALLER)
        self.assertEqual(references([old(),new("ACTIVE")],CALLER,True)[1]["status"],"ACTIVE")
    def test_exact_private_version_and_publish_without_extra_tag(self):
        v=candidate();self.assertTrue(exact_live(v,ID,v["environment"]))
        self.assertFalse(exact_live(v,"z"*20))
        self.assertFalse(exact_live({**v,"resources":{"memory":"134217728"}},ID))
        self.assertFalse(exact_live({**v,"mounts":[{"name":"unexpected"}]},ID))
        self.assertFalse(exact_live(v,ID,{**v["environment"],"EMERGENCY_ENABLED":"1"}))
        with tempfile.TemporaryDirectory() as d:
            p=pathlib.Path(d)/"bundle.zip";p.write_bytes(b"fixture")
            body=publish_request(p,v["environment"],"a"*40)
            self.assertNotIn("tag",body)
            self.assertEqual(body["resources"]["memory"],MEMORY)
            self.assertEqual(body["environment"]["RESERVE_AUTO_TRIGGER_ID"],ID)
    def test_proposed_live_spec_preserves_existing_incident_routes(self):
        op={"responses":{"302":{"description":"Redirect"}},EXT:{"type":"cloud_functions","function_id":FID,"tag":"qr-redirect","service_account_id":CALLER,"payload_format_version":"1.0"}}
        before=extend({"openapi":"3.0.0","info":{"title":"QR","version":"1"},"paths":{p:{ANY:copy.deepcopy(op)} for p in OLD}},FID,MANUAL_TAG)
        saved=digest(before);after=proposal(before,FID,LIVE_TAG)
        self.assertEqual(digest(before),saved)
        self.assertEqual(set(after["paths"]),OLD|NEW|{"/q/status"})
        for p in OLD:self.assertEqual(before["paths"][p],after["paths"][p])
        for p in NEW|{"/q/status"}:
            self.assertTrue(all(x[EXT]["tag"]==LIVE_TAG for x in after["paths"][p].values()))
