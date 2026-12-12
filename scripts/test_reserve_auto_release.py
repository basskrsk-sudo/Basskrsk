import copy
import unittest
from unittest.mock import patch
from reserve_auto_release import (authorize,every_minute,every_five_minutes,timer_kind,live_rule,staged_rule,
    observation_ready,gateway_pair,LIVE_TRIGGER,FID,LIVE_VERSION,STAGE_NAME,STAGE_PAYLOAD,LIVE_PAYLOAD,ECONOMY_PAYLOAD,CONFIRM,record_activation,consistent_status,ECONOMY_VERSION,ECONOMY_SOURCE,stage_economy)
from reserve_auto_stage import STAGE_PURPOSE
from reserve_auto_prepare import digest,proposal
from reserve_manual_deploy import OLD,NEW,EXT,ANY,extend,TAG
from reserve_rollout_preflight import FOLDER,QR_ID,QR_HOST
from reserve_auto_release import NEW_HOST,gateway_binding,same_gateway_binding,change_gateway,verify_attached_activation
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
        self.assertEqual(r["timer"]["cronExpression"],"0/5 * * * ? *")
        self.assertEqual(r["timer"]["payload"],ECONOMY_PAYLOAD)
        legacy=copy.deepcopy(r);legacy["timer"].update(cronExpression="* * * * ? *",payload=LIVE_PAYLOAD)
        self.assertEqual(timer_kind(timer(legacy,"ACTIVE"),CALLER),"legacy")
        for c in ("0/5 * * * ? *","*/5 * ? * * *","0,5,10,15,20,25,30,35,40,45,50,55 * * * ? *"):
            self.assertTrue(every_five_minutes(c))
        for c in ("* * * * ? *","0/2 * * * ? *","1/5 * * * ? *","0/5 * * * ? 2026"):
            self.assertFalse(every_five_minutes(c))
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
        status={"mode":"force_main","revision":8,"target":"main","telemetryFresh":True,"mainHealthy":True,"reserveReady":True,"healthy":6,"failures":0,"cadenceMinutes":5}
        self.assertTrue(observation_ready(status,8))
        for key,value in (("mode","auto"),("revision",9),("target","reserve"),("telemetryFresh",False),("reserveReady",False),("mainHealthy",False),("healthy",5),("failures",1),("cadenceMinutes",1)):
            self.assertFalse(observation_ready({**status,key:value},8))


    def test_only_exact_optional_qr_domain_binding(self):
        g={"id":QR_ID,"folderId":FOLDER,"status":"ACTIVE","domain":QR_HOST}
        d={"domain":NEW_HOST,"domainId":"d"*20,"certificateId":"c"*20,"enabled":True}
        self.assertIsNone(gateway_binding(g))
        self.assertEqual(gateway_binding({**g,"attachedDomains":[d]}),(NEW_HOST,"d"*20,"c"*20))
        for rows in ([{**d,"domain":"evil.example"}],[{**d,"enabled":False}],
                     [{**d,"certificateId":"bad"}],[d,d],None):
            with self.assertRaises(SystemExit):
                gateway_binding({**g,"attachedDomains":rows})
        with self.assertRaises(SystemExit):
            gateway_binding({**g,"id":"z"*20})
        bound={**g,"attachedDomains":[d]}
        binding=gateway_binding(bound)
        same_gateway_binding(lambda _:bound,binding)
        for changed in (g,{**g,"attachedDomains":[{**d,"certificateId":"e"*20}]}):
            with self.assertRaises(SystemExit):
                same_gateway_binding(lambda _:changed,binding)

    def test_spec_only_change_preserves_domain_and_certificate(self):
        d={"domain":NEW_HOST,"domainId":"d"*20,"certificateId":"c"*20,"enabled":True}
        g={"id":QR_ID,"folderId":FOLDER,"status":"ACTIVE","domain":QR_HOST,"attachedDomains":[d]}
        before={"paths":{}}
        after={"paths":{"/q":{}}}
        calls=[]
        def request(url,body,label,method):
            calls.append((body,method))
            return {}
        with patch("reserve_auto_release.spec",return_value=before),patch("reserve_auto_release.wait"),patch("reserve_auto_release.await_spec",return_value=after):
            self.assertEqual(change_gateway(request,lambda _:g,g,before,after),after)
            self.assertEqual(len(calls),1)
            self.assertEqual(set(calls[0][0]),{"updateMask","openapiSpec"})
            self.assertEqual(calls[0][0]["updateMask"],"openapiSpec")
            self.assertEqual(calls[0][1],"PATCH")
            calls.clear()
            changed={**g,"attachedDomains":[{**d,"certificateId":"e"*20}]}
            with self.assertRaises(SystemExit):
                change_gateway(request,lambda _:changed,g,before,after)
            self.assertEqual(calls,[])

    def test_attached_reactivation_requires_exact_cert_and_dns(self):
        import datetime as dt
        binding=(NEW_HOST,"d"*20,"c"*20)
        cert={"id":"c"*20,"folderId":FOLDER,"status":"ISSUED","domains":[NEW_HOST],
              "notAfter":(dt.datetime.now(dt.timezone.utc)+dt.timedelta(days=30)).isoformat()}
        dns={"newPointsToGateway":True,"newCname":{"public":{"confirmed":True,"values":[QR_HOST]},"authoritative":[QR_HOST]}}
        verify_attached_activation(lambda _:self.fail("Unexpected certificate lookup"),None)
        with patch("reserve_auto_release.dns_inventory",return_value=dns):
            verify_attached_activation(lambda _:{"certificates":[cert]},binding)
            for wrong in ({**cert,"id":"e"*20},{**cert,"status":"INVALID"}):
                with self.assertRaises(SystemExit):
                    verify_attached_activation(lambda _:{"certificates":[wrong]},binding)
        with patch("reserve_auto_release.dns_inventory",return_value={**dns,"newPointsToGateway":False}):
            with self.assertRaises(SystemExit):
                verify_attached_activation(lambda _:{"certificates":[cert]},binding)

    def test_record_activation_ignores_duplicate_and_resets_missing_or_unready_cycle(self):
        samples={}
        state={"cadenceMinutes":5,"telemetryFresh":True,"mainHealthy":True,"reserveReady":True,"sampleAt":300000,"observationMs":1500}
        record_activation(samples,state);record_activation(samples,state)
        self.assertEqual(samples,{5:1500})
        record_activation(samples,{**state,"sampleAt":900000})
        self.assertEqual(samples,{15:1500})
        record_activation(samples,{**state,"reserveReady":False})
        self.assertEqual(samples,{})
        for i in range(6):
            record_activation(samples,{**state,"sampleAt":300000*(i+1)})
        self.assertEqual(len(samples),6)
        record_activation(samples,{**state,"sampleAt":None})
        self.assertEqual(samples,{})

    def test_new_confirmation_rejects_old_minute_approval(self):
        with self.assertRaises(SystemExit):
            authorize({"GITHUB_EVENT_NAME":"workflow_dispatch","AUTO_QR_ACTION":"activate","AUTO_QR_CONFIRM":"REVIEWED_COSTS_AND_AMVERA"})


    def test_exact_economy_runtime_stability_and_bounded_old_response_retry(self):
        old={"mode":"force_main","revision":8,"target":"main","cadenceMinutes":1}
        new={**old,"cadenceMinutes":5}
        with patch("reserve_auto_release.candidate",return_value={"id":ECONOMY_VERSION}),patch("reserve_auto_release.time.sleep") as sleep,patch("reserve_auto_release.read_status",side_effect=[new,old,new,new]) as read:
            self.assertEqual(consistent_status(None,None,ECONOMY_VERSION,8,2),new)
            self.assertEqual(read.call_count,4)
            self.assertEqual(sleep.call_count,3)
        with patch("reserve_auto_release.candidate",return_value={"id":ECONOMY_VERSION}),patch("reserve_auto_release.time.sleep"),patch("reserve_auto_release.read_status",return_value=old) as read:
            with self.assertRaises(SystemExit):consistent_status(None,None,ECONOMY_VERSION,8)
            self.assertEqual(read.call_count,5)
        with patch("reserve_auto_release.candidate",return_value={"id":ECONOMY_VERSION}),patch("reserve_auto_release.time.sleep"),patch("reserve_auto_release.read_status",side_effect=[old,{**new,"revision":9}]) as read:
            with self.assertRaises(SystemExit):consistent_status(None,None,ECONOMY_VERSION,8)
            self.assertEqual(read.call_count,2)
        with patch("reserve_auto_release.candidate",return_value={"id":LIVE_VERSION}),patch("reserve_auto_release.read_status") as read:
            with self.assertRaises(SystemExit):consistent_status(None,None,ECONOMY_VERSION,8)
            read.assert_not_called()

    def test_activation_rejects_samples_from_before_current_attempt(self):
        samples={}
        s={"cadenceMinutes":5,"telemetryFresh":True,"mainHealthy":True,"reserveReady":True,"sampleAt":300000,"observationMs":1500}
        record_activation(samples,s,300001)
        self.assertEqual(samples,{})
        record_activation(samples,{**s,"sampleAt":600000},300001)
        self.assertEqual(samples,{10:1500})

    def test_retry_reuses_verified_private_candidate_without_cloud_mutations(self):
        v={"id":ECONOMY_VERSION}
        request=lambda *args,**kwargs:self.fail("Unexpected direct cloud write or new version")
        g={"id":QR_ID,"folderId":FOLDER,"status":"ACTIVE","domain":QR_HOST}
        t=timer(staged_rule(FID,CALLER,"0 0 14 12 ? 2026"))
        with patch("reserve_auto_release.inventory",return_value=(g,{}, {},CALLER,"manual",t)),patch("reserve_auto_release.candidate",return_value=v),patch("reserve_auto_release.economy_source",return_value=ECONOMY_SOURCE),patch("reserve_auto_release.consistent_status",return_value={"telemetryFresh":False}),patch("reserve_auto_release.invoke",return_value={"statusCode":401}) as invoke:
            self.assertEqual(stage_economy(request,None,{},None,8,lambda *a,**k:None),v)
            invoke.assert_called_once()
        with patch("reserve_auto_release.inventory",return_value=(g,{}, {},CALLER,"manual",t)),patch("reserve_auto_release.candidate",return_value={"id":LIVE_VERSION}),patch("reserve_auto_release.economy_source",return_value=None),patch("reserve_auto_release.invoke") as invoke:
            with self.assertRaises(SystemExit):stage_economy(request,None,{},None,8,lambda *a,**k:None)
            invoke.assert_not_called()
