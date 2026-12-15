import unittest
from unittest.mock import patch
import reserve_receipt_provider_probe as p

RUN = "integrated-aaaaaaaaaaaa-123-1"
SETTINGS = {"GITHUB_REPOSITORY":"basskrsk-sudo/Basskrsk","GITHUB_REF":"refs/heads/main",
            "GITHUB_SHA":"a"*40,"GITHUB_RUN_ID":"123","GITHUB_RUN_ATTEMPT":"1"}
ENV = {"EMERGENCY_ENABLED":"0","EMERGENCY_EXPECT_TEST":"1","RESERVE_STAGE_ONLY":"1",
       "RESERVE_TEST_PURCHASE":"1","YOOKASSA_SHOP_ID":p.SHOP,"YOOKASSA_SECRET_KEY":"test_fixture"}

class ReceiptProbeTests(unittest.TestCase):
    def test_exact_payload_has_no_fake_contact(self):
        a,b=p.payload(RUN,True),p.payload(RUN,False)
        self.assertEqual(a["receipt"]["items"],b["receipt"]["items"])
        self.assertEqual(a["receipt"]["customer"],{"email":"reserve-test@example.com"})
        self.assertNotIn("customer",b["receipt"])
        self.assertTrue(b["capture"])
        self.assertNotIn("payment_token",b)
        self.assertNotIn("payment_method_id",b)

    def test_credential_boundary(self):
        rows=[{"id":"a"*20,"tags":["test-purchase"]}]
        with patch.object(p,"isolated_target",return_value=rows):
            with patch.object(p,"version",return_value={"id":"a"*20,"environment":ENV}):
                self.assertEqual(p.test_credentials(None),(p.SHOP,"test_fixture"))
            for env in ({**ENV,"YOOKASSA_SECRET_KEY":"live_fixture"},{**ENV,"YOOKASSA_SHOP_ID":"1409606"},{**ENV,"EMERGENCY_ENABLED":"1"}):
                with patch.object(p,"version",return_value={"id":"a"*20,"environment":env}):
                    with self.assertRaises(SystemExit):p.test_credentials(None)

    def test_test_only_and_no_untrusted_response_data(self):
        a=p.payload(RUN,True)
        good={"test":True,"recipient":{"account_id":p.SHOP},"amount":a["amount"],
              "status":"pending","paid":False,"metadata":a["metadata"]}
        self.assertEqual(p.safe_result(200,good,a)["result"],"created_test_pending")
        for delta in ({"test":False},{"paid":True},{"status":"succeeded"},{"recipient":{"account_id":"1409606"}}):
            with self.assertRaises(SystemExit):p.safe_result(200,{**good,**delta},a)
        out=p.safe_result(400,{"code":"invalid_request","parameter":"receipt.customer","description":"private info"},a)
        self.assertEqual(out,{"result":"rejected_or_unavailable","http":400,"code":"invalid_request","parameter":"receipt.customer"})

    def test_control_and_contactless_are_separate_and_never_confirmed(self):
        calls=[]
        def create(shop,secret,body,key):
            self.assertEqual((shop,secret),(p.SHOP,"test_fixture"))
            calls.append((body,key))
            if "customer" not in body["receipt"]:
                return 400,{"code":"invalid_request","parameter":"receipt.customer"}
            return 200,{"test":True,"recipient":{"account_id":p.SHOP},"amount":body["amount"],
                        "status":"pending","paid":False,"metadata":body["metadata"]}
        with patch.object(p,"test_credentials",return_value=(p.SHOP,"test_fixture")):
            self.assertEqual(p.probe(None,SETTINGS,create),"contactless_not_accepted")
            self.assertEqual(len(calls),2)
            self.assertNotEqual(calls[0][1],calls[1][1])
            self.assertEqual(p.probe(None,SETTINGS,lambda *a:(401,{"code":"invalid_credentials"})),"inconclusive")
