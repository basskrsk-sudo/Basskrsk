import json
import unittest
from unittest.mock import patch
from tempfile import TemporaryDirectory
from pathlib import Path
from reserve_integrated_deploy import *

class Tests(unittest.TestCase):
    def settings(self):
        return {"GITHUB_SHA":"a"*40,"GITHUB_RUN_ID":"123","GITHUB_RUN_ATTEMPT":"1","RESERVE_MAX_BOT_TOKEN":"test-token","RESERVE_CLUB_BINDING":json.dumps({"reviewer":{"chatId":"-701","userId":"702","botId":"703"},"groups":{"telegram":"-101","max":"-102"}})}

    def test_only_private_binding_and_unique_tag(self):
        settings=self.settings()
        self.assertEqual(run_identity(settings),"integrated-"+"a"*12+"-123-1")
        self.assertEqual(unique_tag(settings),run_identity(settings))
        self.assertEqual(max_environment(settings)["EMERGENCY_MAX_PRIVATE_USER_ID"],"702")
        b=json.loads(settings["RESERVE_CLUB_BINDING"])
        b["reviewer"]["chatId"]=b["groups"]["max"]
        settings["RESERVE_CLUB_BINDING"]=json.dumps(b)
        with self.assertRaises(SystemExit):max_environment(settings)

    def test_target_rejects_gateway_reference_or_unsafe_existing_version(self):
        f={"id":FID,"name":NAME,"folderId":FOLDER,"status":"ACTIVE","labels":{"purpose":"reserve-checkout-staging"}}
        g={"id":"b"*20,"folderId":FOLDER}
        v={"functionId":FID,"description":"Disabled checkout staging old","environment":{"EMERGENCY_ENABLED":"0","EMERGENCY_EXPECT_TEST":"1"}}
        def get(url):return {"versions":[v]}
        with patch("reserve_integrated_deploy.cloud_list",side_effect=[[f],[g]]),patch("reserve_integrated_deploy.private_access",return_value=True),patch("reserve_integrated_deploy.spec",return_value={"paths":{"x":FID}}):
            with self.assertRaises(SystemExit):target(get)
        v["environment"]["EMERGENCY_ENABLED"]="1"
        with patch("reserve_integrated_deploy.cloud_list",side_effect=[[f],[g]]),patch("reserve_integrated_deploy.private_access",return_value=True),patch("reserve_integrated_deploy.spec",return_value={"paths":{}}):
            with self.assertRaises(SystemExit):target(get)

    def test_acceptance_rejects_missing_flag_or_real_side_effect(self):
        b={k:True for k in FLAGS}
        run=run_identity(self.settings())
        b.update({"run":run,"paymentsEnabled":False,"realPayments":0,"realMessages":0})
        check_report({"statusCode":200,"body":json.dumps(b)},run)
        for change in ({"cleanup":False},{"receiptTask":False},{"receiptRetry":False},{"run":"different-run"},{"realPayments":1},{"realMessages":1},{"callback":False},{"paymentsEnabled":True}):
            with self.assertRaises(SystemExit):check_report({"statusCode":200,"body":json.dumps({**b,**change})},run)

    def test_quota_diagnostics_are_allowlisted(self):
        self.assertEqual(quota_reason(b'{"message":"quota serverless.functionTags.count exceeded; secret abc"}'),"serverless.functionTags.count")
        self.assertEqual(quota_reason(b'{"message":"private response"}'),"unclassified")
        self.assertEqual(quota_reason(b'x'*65537),"unclassified")

    def test_target_refuses_trigger_reference(self):
        f={"id":FID,"name":NAME,"folderId":FOLDER,"status":"ACTIVE","labels":{"purpose":"reserve-checkout-staging"}}
        g={"id":"b"*20,"folderId":FOLDER}
        trigger={"folderId":FOLDER,"rule":{"timer":{"invokeFunction":{"functionId":FID}}}}
        with patch("reserve_integrated_deploy.target",return_value=[{"id":"c"*20}]),patch("reserve_integrated_deploy.cloud_list",return_value=[trigger]):
            with self.assertRaises(SystemExit):isolated_target(lambda url: {})

    def test_reuses_default_tag_without_deletions_and_checks_exact_run(self):
        settings=self.settings()
        run=run_identity(settings)
        vid="c"*20
        old=[{"tags":["$latest"]+["old-"+str(i) for i in range(9)]}]
        env={"EMERGENCY_ENABLED":"0","EMERGENCY_EXPECT_TEST":"1"}
        current={"id":vid,"description":"Disabled checkout staging "+run,"environment":{**env,"RESERVE_INTEGRATED_RUN":run},"serviceAccountId":RUNTIME,"entrypoint":"index.handler","runtime":"nodejs22"}
        report={**{k:True for k in FLAGS},"run":run,"paymentsEnabled":False,"realPayments":0,"realMessages":0}
        writes=[]
        def request(url,data=None,label=""):
            writes.append((url,data))
            if url==FUNCTIONS+"/versions":
                self.assertNotIn("tag",data)
                self.assertEqual(data["environment"],current["environment"])
                return {"done":True,"response":{"id":vid,"functionId":FID}}
            self.assertIn("tag=%24latest",url)
            self.assertEqual(data,{"action":"reserve-integrated-checkout","run":run})
            return {"statusCode":200,"body":json.dumps(report)}
        with TemporaryDirectory() as d:
            bundle=Path(d)/"candidate.zip"
            bundle.write_bytes(b"fixture")
            with patch("reserve_integrated_deploy.isolated_target",return_value=old) as inspect_target,patch("reserve_integrated_deploy.environment",return_value=dict(env)),patch("reserve_integrated_deploy.version",return_value=current) as inspect_version,patch("reserve_integrated_deploy.private_access",return_value=True):
                deploy(request,bundle,settings)
                self.assertEqual(inspect_target.call_count,2)
                self.assertEqual(inspect_version.call_count,3)
                self.assertTrue(all(call.args[1:]==(FID,LATEST) for call in inspect_version.call_args_list))
            self.assertEqual(len(writes),2)
            writes.clear()
            with patch("reserve_integrated_deploy.isolated_target",return_value=old),patch("reserve_integrated_deploy.environment",return_value=dict(env)),patch("reserve_integrated_deploy.version",return_value={**current,"id":"d"*20}),patch("reserve_integrated_deploy.private_access",return_value=True):
                with self.assertRaises(SystemExit):deploy(request,bundle,settings)
            self.assertEqual(len(writes),1)
