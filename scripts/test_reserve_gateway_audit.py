import copy,json,tempfile,unittest
from pathlib import Path
from unittest.mock import patch
import reserve_gateway_audit as a
from reserve_manual_deploy import OLD,ANY,EXT,TAG,extend
from reserve_auto_prepare import digest,proposal
from reserve_rollout_preflight import QR_ID,QR_HOST,FOLDER

def fixture():
    op={"responses":{"302":{"description":"Redirect"}},EXT:{"type":"cloud_functions","function_id":a.FID,"tag":"qr-redirect","service_account_id":"b"*20,"payload_format_version":"1.0"}}
    return extend({"openapi":"3.0.0","info":{"title":"QR","version":"1"},"paths":{p:{ANY:copy.deepcopy(op)} for p in OLD}},a.FID,TAG)

class GatewayAudit(unittest.TestCase):
    def test_exact_pins_and_provider_server_metadata(self):
        old=fixture();auto=proposal(old,a.FID,a.LIVE_TAG)
        with patch("reserve_auto_release.OLD_SPEC",digest(old)),patch("reserve_auto_release.AFTER_SPEC",digest(auto)),patch.object(a,"OLD_SPEC",digest(old)),patch.object(a,"AFTER_SPEC",digest(auto)):
            result=a.compare(auto)
            self.assertTrue(result["exactGuardAccepted"])
            self.assertTrue(result["reconstructions"]["restored"]["manualPinMatches"])
            changed=copy.deepcopy(auto);changed["servers"]=[{"url":"https://"+QR_HOST}]
            result=a.compare(changed)
            self.assertFalse(result["exactGuardAccepted"])
            self.assertTrue(result["reconstructions"]["restoredWithoutServers"]["manualPinMatches"])
            self.assertTrue(result["reconstructions"]["restoredWithoutServers"]["automaticPinMatches"])
            self.assertFalse(result["activationAllowed"])
    def test_no_unknown_keys_or_values_in_report(self):
        actual=proposal(fixture(),a.FID,a.LIVE_TAG)
        actual["SECRET_KEY_TEST"]={"password":"SECRET_VALUE_TEST"}
        actual["paths"]["/secret-path-test"]={"post":{"secretField":"SECRET_VALUE_TEST"}}
        actual["servers"]=[{"url":"https://username:SECRET_VALUE_TEST@example.org"}]
        actual["paths"]["/q"]["get"][EXT]["secretToken"]="SECRET_VALUE_TEST"
        actual["paths"]["/q"]["get"][EXT]["tag"]="SECRET_TAG_TEST"
        out=json.dumps(a.compare(actual))
        for word in ("SECRET_KEY_TEST","SECRET_VALUE_TEST","/secret-path-test","secretToken","SECRET_TAG_TEST","username"):
            self.assertNotIn(word,out)
    def test_only_two_gets_no_writes_or_invocations(self):
        actual=proposal(fixture(),a.FID,a.LIVE_TAG);base=a.GATEWAYS+"/"+QR_ID
        calls=[]
        def request(url,**kwargs):
            calls.append(url);self.assertEqual(kwargs["method"],"GET");self.assertIsNone(kwargs["data"])
            if url==base:return {"id":QR_ID,"folderId":FOLDER,"status":"ACTIVE","domain":QR_HOST}
            if url==base+":spec?format=JSON":return {"apiGatewayId":QR_ID,"openapiSpec":json.dumps(actual)}
            self.fail("Unexpected URL")
        with tempfile.TemporaryDirectory() as td:
            p=Path(td)/"report.json";result=a.inspect_gateway(request,p)
            self.assertEqual(json.loads(p.read_text()),result)
            for key in ("cloudWrites","functionInvocations","paymentsCreated"):self.assertEqual(result[key],0)
            self.assertEqual(result["managementReads"],2)
        self.assertEqual(calls,[base,base+":spec?format=JSON"])
    def test_wrong_identity_stops_before_spec(self):
        calls=[]
        def request(url,**kwargs):
            calls.append(url);return {"id":"wrong"}
        with tempfile.TemporaryDirectory() as td:
            with self.assertRaises(SystemExit):a.inspect_gateway(request,Path(td)/"report.json")
        self.assertEqual(calls,[a.GATEWAYS+"/"+QR_ID])

if __name__=="__main__":unittest.main()
