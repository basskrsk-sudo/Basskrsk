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

    def test_resume_reuses_verified_release_across_controller_commits(self):
        for sha in ("a"*40,"b"*40,RESUME_RELEASE_SHA):
            self.assertEqual(release_tag({"GITHUB_SHA":sha}),REPAIR_TAG)
        with self.assertRaises(SystemExit):
            release_tag({"GITHUB_SHA":"invalid"})

    def test_timer_readback_equivalent_cron_and_empty_defaults(self):
        wanted=timer_rule(FID,"live-integrated-abcdef",CALLER)
        t={"name":TIMER,"folderId":FOLDER,"id":"e"*20,"labels":{"purpose":"reserve-payment-maintenance"},"rule":copy.deepcopy(wanted),"status":"ACTIVE"}
        for expr in ("*/5 * * * ? *","0/5 * ? * *","0-59/5 * * * ? *","0,5,10,15,20,25,30,35,40,45,50,55 * * * ? *"):
            t["rule"]["timer"]["cronExpression"]=expr
            self.assertTrue(timer_matches(t,wanted),expr)
        x=t["rule"]["timer"].pop("invokeFunction")
        t["rule"]["timer"]["invokeFunctionWithRetry"]={**x,"retrySettings":{"retryAttempts":"0","interval":"0s"},"deadLetterQueue":{}}
        self.assertTrue(timer_matches(t,wanted))
        t["rule"]["timer"]["invokeFunctionWithRetry"]["retrySettings"]={"retryAttempts":"1","interval":"10s"}
        self.assertTrue(timer_matches(t,wanted))
        for field,value,code in (("functionTag","$latest","tag"),("functionId","z"*20,"function"),("serviceAccountId","z"*20,"invoker"),("deadLetterQueue",{"queueId":"queue"},"dlq"),("retrySettings",{"retryAttempts":"5","interval":"60s"},"retry")):
            bad=copy.deepcopy(t)
            bad["rule"]["timer"]["invokeFunctionWithRetry"][field]=value
            self.assertFalse(timer_matches(bad,wanted))
            self.assertFalse(timer_diagnostics(bad,wanted)[code])
        for expr in ("* * * * ? *","0/10 * * * ? *","0/5 8 * * ? *","0/5 * * * MON *","0/5 * * * ? 2026"):
            bad=copy.deepcopy(t)
            bad["rule"]["timer"]["cronExpression"]=expr
            self.assertFalse(timer_matches(bad,wanted))
        bad=copy.deepcopy(t)
        bad["rule"]["timer"]["invokeFunction"]=x
        self.assertFalse(timer_matches(bad,wanted))

    def test_monitoring_reports_only_counts_and_observed_positive_values(self):
        self.assertEqual(metric_state({"metrics":[{"timeseries":{"doubleValues":[0,None,"NaN",0.1]}}]}),{"series":1,"samples":2,"positive":True})
        self.assertFalse(metric_state({"metrics":[]})["positive"])
        with self.assertRaises(SystemExit):
            metric_state({"metrics":[{"timeseries":{"doubleValues":[{}]}}]})
        for metrics,reason in (
            ({"accessErrors":{"positive":True}},"trigger_access_errors"),
            ({"callErrors":{"positive":True}},"trigger_call_errors"),
            ({"readEvents":{"positive":True}},"events_observed_heartbeat_missing"),
            ({"accessErrors":"http_403","readEvents":{"positive":False}},"delivery_unconfirmed")):
            self.assertEqual(diagnose_delivery({"metrics":metrics}),reason)

    def test_timer_diagnostics_queries_only_exact_trigger_version_and_role_subject(self):
        t={"id":"e"*20}
        scope_rows={"accessBindings":[{"roleId":"functions.functionInvoker","subject":{"id":CALLER,"type":"serviceAccount"}},{"roleId":"editor","subject":{"id":"z"*20,"type":"serviceAccount"}}]}
        def get(url):
            if url==IAM_ACCOUNTS+CALLER:return {"id":CALLER,"name":"reserve-invoker"}
            if url==RM+"/folders/"+FOLDER:return {"id":FOLDER,"cloudId":"f"*20}
            if url==RM+"/clouds/"+"f"*20:return {"id":"f"*20,"organizationId":"g"*20}
            if url.endswith(":listAccessBindings?pageSize=100"):return scope_rows
            raise AssertionError(url)
        calls=[]
        def request(url,body,label):
            self.assertEqual(url,MONITORING+"?"+urlencode({"folderId":FOLDER}))
            calls.append(body["query"])
            return {"metrics":[{"timeseries":{"doubleValues":[0,1]}}]}
        d=timer_delivery_report(request,get,t,FID,CALLER,OLD,dt.datetime.now(dt.timezone.utc))
        self.assertEqual(len(calls),5)
        self.assertTrue(all(('trigger="'+t["id"]+'"') in q or ('version="'+OLD+'"') in q for q in calls))
        self.assertEqual(d["scopeRoles"]["function"],["functions.functionInvoker"])
        self.assertEqual(d["invokerName"],"reserve-invoker")
        self.assertEqual(diagnose_delivery(d),"trigger_access_errors")

    def test_retarget_changes_only_existing_rule_tag(self):
        old={"name":TIMER,"folderId":FOLDER,"id":TRIGGER_ID,"labels":{"purpose":"reserve-payment-maintenance"},"rule":timer_rule(FID,OLD_RELEASE_TAG,CALLER_ID),"status":"ACTIVE"}
        new=copy.deepcopy(old)
        new["rule"]["timer"]["invokeFunction"]["functionTag"]=REPAIR_TAG
        requests=[]
        def request(url,data,label,method):
            requests.append((url,data,method))
            return {"done":True}
        observations=iter([old,new])
        self.assertEqual(retarget_timer(request,lambda url:next(observations),old,FID,REPAIR_TAG,CALLER_ID),new)
        self.assertEqual(requests,[(TRIGGERS+"/"+TRIGGER_ID,{"updateMask":"rule","rule":new["rule"]},"PATCH")])
        self.assertEqual(retarget_timer(request,lambda url:new,new,FID,REPAIR_TAG,CALLER_ID),new)
        self.assertEqual(len(requests),1)
        wrong=copy.deepcopy(old)
        wrong["rule"]["timer"]["payload"]="wrong"
        with self.assertRaises(SystemExit):
            retarget_timer(request,lambda url:wrong,wrong,FID,REPAIR_TAG,CALLER_ID)
        self.assertEqual(len(requests),1)

    def test_cutover_requires_real_release_bound_heartbeat_and_matching_complete_trace(self):
        now=1700000000000
        shape={k:True for k in ("object","hasMessages","bounded","type","folder","trigger","payload","fresh","noOperatorAction")}
        status={"heartbeat":{"release":REPAIR_TAG,"triggerId":TRIGGER_ID,"at":now,"stage":"done","ok":True,"complete":True},"trace":{"release":REPAIR_TAG,"at":now,"stage":"done","shape":shape}}
        self.assertTrue(timer_result(status,REPAIR_TAG,now))
        for key,value in (("release",OLD_RELEASE_TAG),("triggerId","b"*20),("at",now-600000),("ok",False),("complete",False)):
            bad=copy.deepcopy(status);bad["heartbeat"][key]=value
            self.assertFalse(timer_result(bad,REPAIR_TAG,now))
        for key,value in (("stage","received"),("at",now-1),("shape",{**shape,"payload":False})):
            bad=copy.deepcopy(status);bad["trace"][key]=value
            self.assertFalse(timer_result(bad,REPAIR_TAG,now))
        self.assertFalse(timer_result({"heartbeat":status["heartbeat"]},REPAIR_TAG,now))
        self.assertEqual(trace_summary({"trace":{"release":REPAIR_TAG,"at":now,"stage":"invalid_event","shape":{"payload":"secret"},"untrusted":"secret"}},REPAIR_TAG,now)["shape"]["payload"],False)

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
