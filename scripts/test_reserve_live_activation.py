import unittest
from unittest.mock import patch
from reserve_live_activation import *

FID="a"*20
CALLER="b"*20
OLD="c"*20


def sample():
    return {"openapi":"3.0.0","info":{"title":"reserve","version":"2"},"paths":{p:{ROUTES[p]:{"responses":{"200":{"description":"ok"}},EXT:{"type":"cloud_functions","function_id":FID,"service_account_id":CALLER,"payload_format_version":"1.0"}}} for p in CORE}}


class Tests(unittest.TestCase):
    def test_pins_only_tag_and_adds_callback_on_release(self):
        old=sample()
        self.assertEqual(operations(old,FID,CORE),("$latest",CALLER))
        pinned=tagged(old,"live-before-"+OLD)
        self.assertEqual(operations(pinned,FID,CORE),("live-before-"+OLD,CALLER))
        final=tagged(pinned,"live-integrated-abcdef",True)
        self.assertEqual(operations(final,FID,set(ROUTES)),("live-integrated-abcdef",CALLER))
        self.assertNotIn("/payment-notify",old["paths"])
        self.assertEqual(final["info"],old["info"])
        self.assertEqual(final["paths"]["/pay"]["post"]["responses"],old["paths"]["/pay"]["post"]["responses"])

    def test_mixed_invoker_or_extra_routes_fail_closed(self):
        for kind in ("extra","mixed","method","foreign"):
            s=sample()
            if kind=="extra":s["paths"]["/other"]={}
            if kind=="mixed":s["paths"]["/pay"]["post"][EXT]["tag"]="other"
            if kind=="method":s["paths"]["/pay"]["get"]={}
            if kind=="foreign":s["paths"]["/pay"]["post"][EXT]["function_id"]="d"*20
            with self.assertRaises(SystemExit):operations(s,FID,CORE)

    def test_timer_is_exact_and_never_uses_latest(self):
        rule=timer_rule(FID,"live-integrated-abcdef",CALLER)
        t={"name":TIMER,"folderId":FOLDER,"id":"e"*20,"labels":{"purpose":"reserve-payment-maintenance"},"rule":rule,"status":"ACTIVE"}
        self.assertTrue(timer_matches(t,rule))
        self.assertFalse(timer_matches({**t,"status":"STOPPED"},rule))
        self.assertEqual(rule["timer"]["cronExpression"],CRON)
        self.assertEqual(rule["timer"]["invokeFunction"]["functionTag"],"live-integrated-abcdef")

    def test_gateway_update_uses_only_spec_and_rejects_concurrent_changes(self):
        g={"id":"e"*20}
        s=sample();after=tagged(s,"live-before-"+OLD)
        calls=[]
        def request(url,data,label,method):
            calls.append((url,data,method));return {"done":True}
        with patch("reserve_live_activation.spec",side_effect=[s,after]):
            gateway_update(request,lambda url:{"id":g["id"],"folderId":FOLDER,"status":"ACTIVE","attachedDomains":[{"domain":PAY_HOST,"enabled":True}]},g,s,after)
        self.assertEqual(calls[0][2],"PATCH")
        self.assertEqual(set(calls[0][1]),{"updateMask","openapiSpec"})
        self.assertEqual(calls[0][1]["updateMask"],"openapiSpec")
        with patch("reserve_live_activation.spec",return_value=after):
            with self.assertRaises(SystemExit):gateway_update(request,lambda url:{},g,s,after)
        self.assertEqual(len(calls),1)
