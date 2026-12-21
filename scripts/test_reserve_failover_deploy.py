import json
import unittest
from reserve_failover_deploy import check_report,FLAGS,deploy,FID,RUNTIME,FUNCTIONS,LATEST
from unittest.mock import patch
from tempfile import TemporaryDirectory
from pathlib import Path

class Tests(unittest.TestCase):
    def test_acceptance_requires_all_flags_and_no_side_effects(self):
        r={k:True for k in FLAGS}
        r.update({"liveRoutingChanged":False,"realPayments":0,"realMessages":0})
        check_report({"statusCode":200,"body":json.dumps(r)})
        for patch in ({"cleanup":False},{"realPayments":1},{"realMessages":1},{"liveRoutingChanged":True},{"duplicateRejected":False}):
            with self.assertRaises(SystemExit):
                check_report({"statusCode":200,"body":json.dumps({**r,**patch})})


    def test_push_cannot_allocate_an_isolated_cloud_version(self):
        for settings in ({"GITHUB_EVENT_NAME":"push"},{"GITHUB_EVENT_NAME":"workflow_dispatch"},{"GITHUB_EVENT_NAME":"push","RESERVE_CONTROL_CONFIRM":"RUN_ISOLATED_CONTROL_TRIAL"}):
            with self.assertRaises(SystemExit):
                deploy(lambda *a,**k:self.fail("Unexpected cloud request"),None,settings)

    def test_isolated_trial_uses_no_custom_tag_and_checks_latest(self):
        settings={"GITHUB_EVENT_NAME":"workflow_dispatch","RESERVE_CONTROL_CONFIRM":"RUN_ISOLATED_CONTROL_TRIAL","GITHUB_SHA":"a"*40,"GITHUB_RUN_ID":"123","GITHUB_RUN_ATTEMPT":"1"}
        env={"RESERVE_INTEGRATED_CANDIDATE":"1","RESERVE_INTEGRATED_EXPIRES":"123456","RESERVE_STAGE_ONLY":"1","EMERGENCY_ENABLED":"0","EMERGENCY_EXPECT_TEST":"1"}
        expected={k:v for k,v in env.items() if not k.startswith("RESERVE_INTEGRATED_")}
        expected.update(RESERVE_CONTROL_CANDIDATE="1",RESERVE_CONTROL_EXPIRES="123456")
        current={"id":"c"*20,"description":"Disabled checkout staging failover control control-"+"a"*12+"-123-1","environment":expected,"serviceAccountId":RUNTIME,"entrypoint":"index.handler","runtime":"nodejs22"}
        old=[{"tags":["$latest"]+["old-"+str(i) for i in range(9)]}]
        report={**{k:True for k in FLAGS},"liveRoutingChanged":False,"realPayments":0,"realMessages":0}
        writes=[]
        def request(url,data=None,label=""):
            writes.append((url,data))
            if url==FUNCTIONS+"/versions":
                self.assertNotIn("tag",data)
                self.assertEqual(data["environment"],expected)
                self.assertEqual(data["description"],current["description"])
                return {"done":True,"response":{"id":current["id"],"functionId":FID}}
            self.assertIn("tag=%24latest",url)
            self.assertEqual(data,{"action":"reserve-control-acceptance"})
            return {"statusCode":200,"body":json.dumps(report)}
        with TemporaryDirectory() as d:
            bundle=Path(d)/"candidate.zip"
            bundle.write_bytes(b"fixture")
            with patch("reserve_failover_deploy.isolated_target",return_value=old) as inspect_target,patch("reserve_failover_deploy.environment",return_value=dict(env)),patch("reserve_failover_deploy.version",return_value=current) as inspect_version,patch("reserve_failover_deploy.private_access",return_value=True):
                deploy(request,bundle,settings)
                self.assertEqual(inspect_target.call_count,2)
                self.assertEqual(inspect_version.call_count,3)
                self.assertTrue(all(call.args[1:]==(FID,LATEST) for call in inspect_version.call_args_list))
            self.assertEqual(len(writes),2)
            writes.clear()
            with patch("reserve_failover_deploy.isolated_target",return_value=old),patch("reserve_failover_deploy.environment",return_value=dict(env)),patch("reserve_failover_deploy.version",side_effect=[current,{**current,"id":"d"*20}]),patch("reserve_failover_deploy.private_access",return_value=True):
                with self.assertRaises(SystemExit):deploy(request,bundle,settings)
            self.assertEqual(len(writes),1)
            writes.clear()
            with patch("reserve_failover_deploy.isolated_target",side_effect=[old,SystemExit("Trigger references staging")]),patch("reserve_failover_deploy.environment",return_value=dict(env)),patch("reserve_failover_deploy.version",return_value=current),patch("reserve_failover_deploy.private_access",return_value=True):
                with self.assertRaises(SystemExit):deploy(request,bundle,settings)
            self.assertEqual(len(writes),1)
            writes.clear()
            with patch("reserve_failover_deploy.isolated_target",return_value=[current]),patch("reserve_failover_deploy.environment",return_value=dict(env)):
                with self.assertRaises(SystemExit):deploy(request,bundle,settings)
            self.assertEqual(writes,[])
