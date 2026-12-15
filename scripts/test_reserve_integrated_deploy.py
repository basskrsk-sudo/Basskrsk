import json
import unittest
from unittest.mock import patch
from reserve_integrated_deploy import *

class Tests(unittest.TestCase):
    def settings(self):
        return {"GITHUB_SHA":"a"*40,"GITHUB_RUN_ID":"123","GITHUB_RUN_ATTEMPT":"1","RESERVE_MAX_BOT_TOKEN":"test-token","RESERVE_CLUB_BINDING":json.dumps({"reviewer":{"chatId":"-701","userId":"702","botId":"703"},"groups":{"telegram":"-101","max":"-102"}})}

    def test_only_private_binding_and_unique_tag(self):
        settings=self.settings()
        self.assertEqual(unique_tag(settings),"integrated-"+"a"*12+"-123-1")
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
        b.update({"paymentsEnabled":False,"realPayments":0,"realMessages":0})
        check_report({"statusCode":200,"body":json.dumps(b)})
        for change in ({"cleanup":False},{"receiptTask":False},{"receiptRetry":False},{"realPayments":1},{"realMessages":1},{"callback":False},{"paymentsEnabled":True}):
            with self.assertRaises(SystemExit):check_report({"statusCode":200,"body":json.dumps({**b,**change})})
