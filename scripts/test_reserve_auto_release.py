import copy
import unittest
from unittest.mock import patch
from reserve_auto_release import (authorize,every_minute,every_five_minutes,timer_kind,live_rule,staged_rule,
    observation_ready,gateway_pair,LIVE_TRIGGER,FID,LIVE_VERSION,STAGE_NAME,STAGE_PAYLOAD,LIVE_PAYLOAD,ECONOMY_PAYLOAD,CONFIRM,record_activation,consistent_status,ECONOMY_VERSION,ECONOMY_SOURCE,stage_economy,record_runtime,runtime_budget,require_runtime_budget,manual_status,manual_diagnostic)
from reserve_auto_stage import STAGE_PURPOSE
from reserve_auto_prepare import digest,proposal
from reserve_manual_deploy import OLD,NEW,EXT,ANY,extend,TAG
from reserve_rollout_preflight import FOLDER,QR_ID,QR_HOST
from reserve_auto_release import NEW_HOST,gateway_binding,same_gateway_binding,change_gateway,verify_attached_activation,every_ten_minutes,TEN_PAYLOAD,ten_source,stage_ten,RECENT_DURATIONS,safe_probe_codes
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
        # Include a gateway-wide wildcard to demonstrate that only the
        # public status path overrides it; existing routes remain unchanged.
        old["x-yc-apigateway"]={"cors":{"origin":"*"}}
        baseline=proposal(old,FID,"auto-qr-live-v1")
        after=copy.deepcopy(baseline)
        after["paths"]["/q/status"]["x-yc-apigateway-cors"]={"origin":False}
        with patch("reserve_auto_release.OLD_SPEC",digest(old)),patch("reserve_auto_release.AFTER_SPEC",digest(baseline)):
            self.assertEqual(gateway_pair(old),(old,after,CALLER,"manual"))
            self.assertEqual(gateway_pair(after),(old,after,CALLER,"automatic"))
            self.assertEqual(gateway_pair(baseline),(old,baseline,CALLER,"automatic"))
            self.assertEqual(after["x-yc-apigateway"],old["x-yc-apigateway"])
            self.assertEqual({p:after["paths"][p] for p in OLD},{p:old["paths"][p] for p in OLD})
            wrong=copy.deepcopy(after);wrong["paths"]["/q/status"]["x-yc-apigateway-cors"]={"origin":True}
            with self.assertRaises(SystemExit):gateway_pair(wrong)
            wrong=copy.deepcopy(after);wrong["paths"]["/q/status"]["get"][EXT]["function_id"]="z"*20
            with self.assertRaises(SystemExit):gateway_pair(wrong)
            wrong=copy.deepcopy(after);wrong["paths"]["/q"]["get"][EXT]["tag"]="$latest"
            with self.assertRaises(SystemExit):gateway_pair(wrong)
    def test_public_status_still_rejects_all_untrusted_cors(self):
        from reserve_auto_release import public_smoke
        def reply(origin,host=QR_HOST):
            headers={"cache-control":"no-store"}
            if origin!="https://evil.example":headers["access-control-allow-origin"]=origin
            return {"ok":True,"target":"main"},headers
        with patch("reserve_auto_release.status_http",side_effect=reply),patch("reserve_auto_release.smoke") as smoke:
            public_smoke();smoke.assert_called_once_with("main")
        for value in ("*","https://evil.example","", "https://hvostmarket-qr.deploya.online"):
            def broad(origin,host=QR_HOST):
                body,headers=reply(origin,host)
                if origin=="https://evil.example":headers["access-control-allow-origin"]=value
                return body,headers
            with patch("reserve_auto_release.status_http",side_effect=broad),patch("reserve_auto_release.smoke") as smoke:
                with self.assertRaisesRegex(SystemExit,"CORS too broad"):public_smoke()
                smoke.assert_not_called()

    def test_inspection_reports_public_non_200_without_exposing_response(self):
        from email.message import Message
        from io import BytesIO
        from urllib.error import HTTPError,URLError
        from unittest.mock import MagicMock
        from reserve_auto_release import inspect_public_status,LEGACY
        headers=Message()
        headers["Cache-Control"]="no-store"
        origin="https://"+LEGACY
        headers["Access-Control-Allow-Origin"]=origin
        opener=MagicMock()
        opener.open.side_effect=HTTPError("https://"+QR_HOST+"/q/status",503,"Unavailable",headers,BytesIO(b'{"ok":false}'))
        row=inspect_public_status(origin,lambda:opener)
        self.assertEqual({k:v for k,v in row.items() if k!="checkedAtMs"},
                         {"http":503,"result":"unconfirmed","cors":"match","noStore":True})
        req=opener.open.call_args.args[0]
        self.assertEqual(req.full_url,"https://"+QR_HOST+"/q/status")
        self.assertEqual(req.get_method(),"GET")
        self.assertEqual(req.get_header("Origin"),origin)
        self.assertEqual(opener.open.call_args.kwargs,{"timeout":10})
        opener.open.side_effect=URLError("internal detail not for logs")
        self.assertEqual(inspect_public_status(None,lambda:opener)["result"],"unreachable")
        response=MagicMock();response.status=200;response.headers=headers
        opener.open.side_effect=None;opener.open.return_value.__enter__.return_value=response
        response.read.return_value=b'{"ok":true,"target":"main"}'
        row=inspect_public_status(origin,lambda:opener)
        self.assertEqual((row["result"],row["target"]),("confirmed","main"))
        response.read.return_value=b'{"ok":true,"target":"private-data"}'
        row=inspect_public_status(origin,lambda:opener)
        self.assertEqual(row["result"],"unexpected_response")
        self.assertNotIn("target",row)
        headers.add_header("Access-Control-Allow-Origin","*")
        self.assertEqual(inspect_public_status(origin,lambda:opener)["cors"],"duplicate")
        with self.assertRaises(SystemExit):inspect_public_status("https://evil.example",lambda:opener)

    def test_inspect_public_qr_is_bounded_and_only_runs_for_automatic_gateway(self):
        from reserve_auto_release import inspect_public_qr,release,LEGACY,DEPLOYA_ORIGIN,PRODUCT
        from tempfile import TemporaryDirectory
        from pathlib import Path
        import json
        with patch("reserve_auto_release.inspect_public_status",return_value={"result":"unconfirmed"}) as status,patch("reserve_auto_release.public_probe",return_value={"http":302,"redirect":"main"}) as probe:
            report=inspect_public_qr()
            self.assertEqual([x.args for x in status.call_args_list],[(),("https://"+LEGACY,),(DEPLOYA_ORIGIN,)])
            probe.assert_called_once_with(QR_HOST,PRODUCT)
            self.assertEqual(report["direct"]["result"],"unconfirmed")
            self.assertEqual(report["productRoute"]["redirect"],"main")
        g={"id":QR_ID,"folderId":FOLDER,"status":"ACTIVE","domain":QR_HOST}
        t=timer(live_rule(CALLER,3,"warm-first-v6"),"ACTIVE")
        v={"id":"v"*20}
        request=lambda *args,**kwargs:self.fail("Unexpected direct cloud request")
        with TemporaryDirectory() as tmp:
            for route in ("automatic","manual"):
                with patch("reserve_auto_release.inventory",return_value=(g,{}, {},CALLER,route,t)),patch("reserve_auto_release.candidate",return_value=v),patch("reserve_auto_release.warm_source",return_value="a"*40),patch("reserve_auto_release.consistent_status",return_value={"telemetryFresh":False}),patch("reserve_auto_release.inspect_public_qr",return_value=report) as public,patch("reserve_auto_release.dns_report",return_value={}):
                    result=release(request,{"GITHUB_EVENT_NAME":"push"},Path(tmp)/"report.json")
                    self.assertEqual(result["newCloudVersionsCreated"],0)
                    self.assertTrue(result["readOnly"])
                    self.assertEqual(result["stage"],"inspection_complete")
                    self.assertEqual(public.call_count,int(route=="automatic"))
                    self.assertEqual("publicQrInspection" in result,route=="automatic")
                    self.assertEqual(json.loads((Path(tmp)/"report.json").read_text()),result)

    def test_automatic_recovery_evidence_requires_fresh_runtime_and_matching_public_routes(self):
        from reserve_auto_release import recovery_evidence,WARM_PROFILE
        source="a"*40
        status={"mode":"auto","target":"main","sourceSha":source,"cadenceMinutes":3,
                "probeProfile":WARM_PROFILE,"sampleProfile":WARM_PROFILE,"sampleAt":1800000000000,
                "telemetryFresh":True,"healthy":6,"failures":0,"mainHealthy":True,"sampleMain":"healthy",
                "reserveReady":True,"sampleReserveReady":True}
        def public(target):
            row={"http":200,"result":"confirmed","target":target,"noStore":True,"cors":"match"}
            return {"direct":{**row,"cors":"absent"},"legacyOrigin":row,"deployaOrigin":row,
                    "productRoute":{"http":302,"redirect":target,"tls":True,"cors":True}}
        result=recovery_evidence(status,public("main"),source)
        self.assertTrue(result["automaticRecoveryConfirmed"])
        self.assertEqual(result["state"],"automatic_main_confirmed")
        self.assertFalse(result["realPurchaseVerified"])
        for key,value in (("mode","force_main"),("healthy",5),("telemetryFresh",False),("sampleMain","down"),("failures",1),("sourceSha","b"*40),("cadenceMinutes",10)):
            self.assertFalse(recovery_evidence({**status,key:value},public("main"),source)["automaticRecoveryConfirmed"])
        for key in ("direct","legacyOrigin","deployaOrigin","productRoute"):
            bad=public("main");bad[key]={}
            self.assertFalse(recovery_evidence(status,bad,source)["automaticRecoveryConfirmed"])
        self.assertFalse(recovery_evidence(status,public("reserve"),source)["automaticRecoveryConfirmed"])
        s={**status,"target":"reserve","healthy":0,"failures":2,"mainHealthy":False,"sampleMain":"down"}
        self.assertEqual(recovery_evidence(s,public("reserve"),source)["state"],"automatic_reserve_confirmed")
        self.assertFalse(recovery_evidence(s,public("reserve"),source)["automaticRecoveryConfirmed"])

    def test_public_status_duplicate_origin_headers_fail_closed(self):
        from email.message import Message
        from unittest.mock import MagicMock
        from reserve_auto_release import status_http
        headers=Message()
        headers.add_header("Access-Control-Allow-Origin","*")
        headers.add_header("Access-Control-Allow-Origin","https://evil.example")
        response=MagicMock();response.status=200;response.headers=headers
        response.read.return_value=b'{"ok":true,"target":"main"}'
        opener=MagicMock();opener.open.return_value.__enter__.return_value=response
        with patch("reserve_auto_release.build_opener",return_value=opener):
            with self.assertRaisesRegex(SystemExit,"CORS duplicate"):status_http("https://evil.example")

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


    def test_run_18_all_observed_cycles_exceed_budget_even_if_healthy_only_passes(self):
        # Distinct stored observations from actual activation run 49005045173.
        from reserve_auto_budget import economy_projection
        durations=[9214,11370,9470,9944,1771,2872]
        runtime={}
        ready={}
        for i,d in enumerate(durations):
            s={"cadenceMinutes":5,"telemetryFresh":True,"main":"uncertain" if i<4 else "healthy",
               "mainHealthy":i>=4,"reserveReady":True,"sampleAt":(i+1)*300000,"observationMs":d}
            self.assertTrue(record_runtime(runtime,s,1))
            self.assertFalse(record_runtime(runtime,s,1))
            record_activation(ready,s,1)
        self.assertEqual(len(ready),2)
        self.assertTrue(economy_projection(list(ready.values()))["withinTarget"])
        report=runtime_budget(runtime)
        self.assertEqual(report["sampleCount"],6)
        self.assertEqual(report["healthyCount"],2)
        self.assertEqual(report["uncertainCount"],4)
        self.assertAlmostEqual(report["forecast"]["conservative"]["roundedHandlerGiBHours"],5.880,places=3)
        self.assertFalse(report["forecast"]["withinTarget"])
        with self.assertRaises(SystemExit):require_runtime_budget(report)
        with self.assertRaises(SystemExit):require_runtime_budget(report,final=True)

    def test_runtime_budget_keeps_gaps_and_excludes_stale_and_old_samples(self):
        samples={}
        s={"cadenceMinutes":5,"telemetryFresh":True,"main":"healthy","reserveReady":True,
           "sampleAt":300000,"observationMs":1500}
        for change in ({"cadenceMinutes":1},{"telemetryFresh":False},{"sampleAt":None},
                       {"observationMs":None},{"sampleAt":360000}):
            self.assertFalse(record_runtime(samples,{**s,**change},1))
        self.assertFalse(record_runtime(samples,s,300001))
        self.assertTrue(record_runtime(samples,s,1))
        self.assertTrue(record_runtime(samples,{**s,"sampleAt":900000},1))
        report=runtime_budget(samples)
        self.assertEqual(report["sampleCount"],2)
        self.assertEqual(report["unobservedSlotsBetweenSamples"],1)
        self.assertTrue(report["missingSamplesAreNotZero"])
        self.assertFalse(report["enoughSamples"])
        require_runtime_budget(report)
        with self.assertRaises(SystemExit):require_runtime_budget(report,final=True)
        with self.assertRaises(SystemExit):record_runtime(samples,{**s,"observationMs":2000},1)

    def test_manual_diagnosis_is_single_read_and_only_allowlisted_codes(self):
        import json
        state={"mode":"force_main","revision":8,"target":"main","main":"uncertain",
               "reserveReady":True,"mainHealthy":False,"catalog":True,"maintenance":True,
               "manualOnly":True,"checks":{"live":"ok","health":"unknown","checkout":"ok","reserve":"ok"},
               "probeCodes":{"live":"ok","health":"timeout","checkout":"unexpected private text","reserve":"form_available","other":"private"}}
        response={"statusCode":200,"body":json.dumps({"ok":True,"status":state})}
        with patch("reserve_auto_release.invoke",return_value=response) as invoke:
            report=manual_diagnostic(None)
            invoke.assert_called_once()
            self.assertTrue(report["available"])
            self.assertEqual(report["probeCodes"],{"live":"ok","health":"timeout","checkout":"unknown","reserve":"form_available"})
            self.assertNotIn("private",json.dumps(report))
        with patch("reserve_auto_release.invoke",side_effect=SystemExit("private provider response")) as invoke:
            self.assertEqual(manual_diagnostic(None),{"available":False,"reason":"manual_health_unconfirmed"})
            invoke.assert_called_once()


    def test_ten_minute_rule_cadence_and_runtime_budget(self):
        r=live_rule(CALLER,10)
        self.assertEqual(r["timer"]["cronExpression"],"0/10 * * * ? *")
        self.assertEqual(r["timer"]["payload"],TEN_PAYLOAD)
        self.assertEqual(timer_kind(timer(r,"ACTIVE"),CALLER),"live10")
        self.assertTrue(every_ten_minutes("0,10,20,30,40,50 * * * ? *"))
        self.assertFalse(every_ten_minutes("0/5 * * * ? *"))
        x=copy.deepcopy(r);x["timer"]["payload"]=ECONOMY_PAYLOAD
        self.assertEqual(timer_kind(timer(x,"ACTIVE"),CALLER),"mixed")
        runtime={};ready={}
        for i,d in enumerate(RECENT_DURATIONS):
            st={"cadenceMinutes":10,"sampleAt":600000*(i+1),"observationMs":d,"telemetryFresh":True,
                "main":"healthy" if i in (0,2,5) else "uncertain","mainHealthy":i in (0,2,5),"reserveReady":True}
            self.assertFalse(record_runtime(runtime,st,0,5))
            self.assertTrue(record_runtime(runtime,st,0,10))
            record_activation(ready,st,0,10)
        self.assertEqual(len(ready),0)
        report=runtime_budget(runtime,10)
        self.assertEqual(report["sampleCount"],7)
        self.assertEqual(report["uncertainCount"],4)
        self.assertEqual(report["forecast"]["base"]["calls"],4464)
        self.assertAlmostEqual(report["forecast"]["conservative"]["roundedHandlerGiBHours"],2.64,places=2)
        require_runtime_budget(report,final=True)

    def test_ten_runtime_requires_new_cadence_no_old_observations(self):
        old={"mode":"force_main","revision":8,"target":"main","cadenceMinutes":5}
        new={**old,"cadenceMinutes":10}
        ident="z"*20
        with patch("reserve_auto_release.candidate",return_value={"id":ident}),patch("reserve_auto_release.time.sleep"),patch("reserve_auto_release.read_status",side_effect=[old,new,new]):
            self.assertEqual(consistent_status(None,None,ident,8,2),new)
        self.assertEqual(safe_probe_codes({"health":"timeout","checkout":"private text"}),{"live":"unknown","health":"timeout","checkout":"unknown","reserve":"unknown"})

    def test_ten_candidate_reuse_does_not_publish(self):
        ident="z"*20
        v={"id":ident}
        g={"id":QR_ID,"folderId":FOLDER,"status":"ACTIVE","domain":QR_HOST}
        t=timer(staged_rule(FID,CALLER,"0 0 14 12 ? 2026"))
        request=lambda *a,**k:self.fail("Unexpected cloud mutation")
        with patch("reserve_auto_release.inventory",return_value=(g,{}, {},CALLER,"manual",t)),patch("reserve_auto_release.candidate",return_value=v),patch("reserve_auto_release.ten_source",return_value="a"*40),patch("reserve_auto_release.read_status",return_value={"mode":"force_main","target":"main","revision":8}),patch("reserve_auto_release.consistent_status",return_value={"telemetryFresh":False}):
            self.assertEqual(stage_ten(request,None,{"GITHUB_SHA":"a"*40},None,{},None,8,lambda *a,**k:None),v)


    def test_serial_runtime_requires_distinct_profile(self):
        from reserve_auto_release import SERIAL_PROFILE,SERIAL_PAYLOAD,require_reserve_readiness
        r=live_rule(CALLER,10,SERIAL_PROFILE)
        self.assertEqual(r["timer"]["payload"],SERIAL_PAYLOAD)
        self.assertEqual(timer_kind(timer(r,"ACTIVE"),CALLER),"live10v4")
        old={"mode":"force_main","revision":8,"target":"main","cadenceMinutes":10}
        new={**old,"probeProfile":SERIAL_PROFILE}
        v={"id":"z"*20,"environment":{"RESERVE_AUTO_PROBE_PROFILE":SERIAL_PROFILE}}
        with patch("reserve_auto_release.candidate",return_value=v),patch("reserve_auto_release.time.sleep"),patch("reserve_auto_release.read_status",side_effect=[old,new,new]):
            self.assertEqual(consistent_status(None,None,v["id"],8,2),new)
        failed={10:{"reserveReady":False},20:{"reserveReady":False},30:{"reserveReady":False}}
        with self.assertRaises(SystemExit):require_reserve_readiness(failed)
        require_reserve_readiness({10:{"reserveReady":False},20:{"reserveReady":False}})
        require_reserve_readiness({**failed,30:{"reserveReady":True}})
        require_reserve_readiness({10:failed[10],30:failed[20],40:failed[30]})


    def test_run28_transient_private_status_retries_only_read_only_action(self):
        import json
        from reserve_auto_release import read_status_retry
        state={"mode":"force_main","revision":8,"target":"main","main":"healthy","mainHealthy":True,"reserveReady":True,"telemetryFresh":False,"healthy":0,"failures":0,"cadenceMinutes":10,"sampleAt":None,"observationMs":None,"probeProfile":"serial-v4"}
        good={"statusCode":200,"body":json.dumps({"ok":True,"status":state})}
        temporary={"statusCode":503,"body":json.dumps({"ok":False,"stage":"auto_router"})}
        guards=[]
        with patch("reserve_auto_release.invoke",side_effect=[temporary,temporary,good]) as invoke,patch("reserve_auto_release.time.sleep") as sleep:
            self.assertEqual(read_status_retry(None,verify_retry=lambda:guards.append(True))["revision"],8)
            self.assertEqual(invoke.call_count,3)
            self.assertEqual(guards,[True,True])
            self.assertEqual([x.args[0] for x in sleep.call_args_list],[8,20])
            self.assertTrue(all(x.args[-1]=={"action":"reserve-auto-status"} for x in invoke.call_args_list))
        with patch("reserve_auto_release.invoke",return_value=temporary) as invoke,patch("reserve_auto_release.time.sleep"):
            with self.assertRaises(SystemExit):read_status_retry(None)
            self.assertEqual(invoke.call_count,3)

    def test_private_status_security_and_schema_failures_are_not_retried(self):
        import json
        from reserve_auto_release import read_status_retry
        for bad in ({"statusCode":503,"body":json.dumps({"ok":False,"stage":"configuration"})},
                    {"statusCode":401,"body":json.dumps({"ok":False,"stage":"auto_router"})},
                    {"statusCode":200,"body":json.dumps({"ok":True,"status":{"private":"bad"}})}):
            with patch("reserve_auto_release.invoke",return_value=bad) as invoke,patch("reserve_auto_release.time.sleep") as sleep:
                with self.assertRaises(SystemExit):read_status_retry(None)
                invoke.assert_called_once();sleep.assert_not_called()
        for error,retry in ((SystemExit("Private QR read-only invocation: HTTP 503"),True),
                            (SystemExit("Private QR read-only invocation: HTTP 403"),False),
                            (SystemExit("Private QR read-only invocation: TimeoutError"),True)):
            with patch("reserve_auto_release.invoke",side_effect=error) as invoke,patch("reserve_auto_release.time.sleep"):
                with self.assertRaises(SystemExit):read_status_retry(None)
                self.assertEqual(invoke.call_count,3 if retry else 1)

    def test_run34_urllib_wrapped_transport_faults_are_classified_without_raw_details(self):
        import errno,http.client,socket,ssl
        from urllib.error import URLError
        from reserve_auto_release import private_status_transport_code,TRANSIENT_TRANSPORT_CODES
        cases=[
            (URLError(TimeoutError("secret")), "TimeoutError", True),
            (URLError(socket.gaierror(socket.EAI_AGAIN,"private host")), "TemporaryDNS", True),
            (URLError(ConnectionResetError(errno.ECONNRESET,"private address")), "ConnectionResetError", True),
            (URLError(http.client.RemoteDisconnected("private response")), "RemoteDisconnected", True),
            (URLError(OSError(errno.ENETUNREACH,"private network")), "NetworkUnreachable", True),
            (URLError(ConnectionRefusedError("private address")), "ConnectionRefusedError", True),
            (URLError(ssl.SSLCertVerificationError("private certificate")), "TLSVerificationError", False),
            (URLError(ssl.SSLError("private TLS")), "TLSFailure", False),
            (URLError(socket.gaierror(socket.EAI_NONAME,"private host")), "DNSFailure", False),
            (URLError("timeout-looking private string"), "URLError", False),
            (ValueError("private malformed data"), "UnclassifiedTransportError", False),
        ]
        for error,code,retry in cases:
            with self.subTest(code=code):
                self.assertEqual(private_status_transport_code(error),code)
                self.assertEqual(code in TRANSIENT_TRANSPORT_CODES,retry)

    def test_run34_real_workflow_request_preserves_only_exact_status_transport_code(self):
        import json,socket,textwrap,urllib.error,urllib.parse,urllib.request
        from pathlib import Path
        from unittest.mock import Mock
        from reserve_auto_release import read_status_retry
        source=(Path(__file__).resolve().parents[1]/".github/workflows/reserve-auto-prepare.yml").read_text()
        # Run the actual workflow transport definition, not an imitation.
        python=textwrap.dedent(source.split("          # auto-prepare-v1\n",1)[1].split("          # auto-prepare-end",1)[0])
        function=python[python.index("def request("):python.index("\nurl=os.environ[")]
        opener=Mock()
        scope={"urllib":urllib,"json":json,"opener":opener}
        exec(compile(function,"workflow-request","exec"),scope)
        request=scope["request"]
        label="Private QR read-only invocation"
        url="https://functions.yandexcloud.net/"+"a"*20
        error=urllib.error.URLError(socket.gaierror(socket.EAI_AGAIN,"private DNS detail"))
        opener.open.side_effect=error
        for action,wanted in (("reserve-auto-status","TemporaryDNS"),("reserve-manual-status","URLError")):
            with self.assertRaises(SystemExit) as caught:request(url,"private token",{"action":action},label=label)
            self.assertEqual(str(caught.exception),label+": "+wanted)
        # Exact status retry: two read-only failures then genuine valid result;
        # each retry must recheck the caller's guard, and no sample is invented.
        state={"mode":"force_main","revision":8,"target":"main","main":"healthy","mainHealthy":True,"reserveReady":True,"telemetryFresh":False,"healthy":0,"failures":0}
        good={"statusCode":200,"body":json.dumps({"ok":True,"status":state})}
        from contextlib import nullcontext
        response=Mock()
        response.read.return_value=json.dumps(good).encode()
        opener.open.reset_mock()
        opener.open.side_effect=[error,error,nullcontext(response)]
        guard=Mock()
        with patch("reserve_auto_release.time.sleep") as sleep:
            checked=read_status_retry(lambda url,data=None,label="API":request(url,"private token",data,label=label),verify_retry=guard)
        self.assertEqual(checked["revision"],8)
        self.assertEqual(opener.open.call_count,3)
        self.assertEqual(guard.call_count,2)
        self.assertEqual([x.args[0] for x in sleep.call_args_list],[8,20])
        for call in opener.open.call_args_list:
            self.assertEqual(json.loads(call.args[0].data),{"action":"reserve-auto-status"})
            self.assertEqual(call.kwargs["timeout"],20)

    def test_run34_unknown_or_permanent_transport_and_retry_guard_fail_closed(self):
        from reserve_auto_release import read_status_retry
        for code in ("URLError","TLSVerificationError","TLSFailure","DNSFailure","UnclassifiedTransportError"):
            with patch("reserve_auto_release.invoke",side_effect=SystemExit("Private QR read-only invocation: "+code)) as invoke,patch("reserve_auto_release.time.sleep") as sleep:
                with self.assertRaises(SystemExit):read_status_retry(None)
                invoke.assert_called_once();sleep.assert_not_called()
        with patch("reserve_auto_release.invoke",side_effect=SystemExit("Private QR read-only invocation: TemporaryDNS")) as invoke,patch("reserve_auto_release.time.sleep"):
            def changed():raise SystemExit("Exact inventory changed")
            with self.assertRaisesRegex(SystemExit,"Exact inventory changed"):
                read_status_retry(None,verify_retry=changed)
            invoke.assert_called_once()

    def test_status_outage_manual_gateway_can_stop_timer_without_owner_read(self):
        from reserve_auto_release import restore_failed_activation,SERIAL_VERSION
        old={"manual":True};after={"automatic":True}
        with patch("reserve_auto_release.OLD_SPEC",digest(old)),patch("reserve_auto_release.same_gateway_binding"),patch("reserve_auto_release.candidate",return_value={"id":SERIAL_VERSION}),patch("reserve_auto_release.spec",return_value=old),patch("reserve_auto_release.restore_timer") as stop,patch("reserve_auto_release.read_status_retry",side_effect=SystemExit("status unavailable")) as status,patch("reserve_auto_release.change_gateway") as change:
            restore_failed_activation(None,None,{},None,after,old,CALLER,8,SERIAL_VERSION)
            stop.assert_called_once_with(None,None,CALLER);status.assert_not_called();change.assert_not_called()
        with patch("reserve_auto_release.same_gateway_binding"),patch("reserve_auto_release.candidate",return_value={"id":SERIAL_VERSION}),patch("reserve_auto_release.spec",return_value=after),patch("reserve_auto_release.restore_timer") as stop,patch("reserve_auto_release.read_status_retry",return_value={"mode":"force_reserve","revision":9,"target":"reserve"}),patch("reserve_auto_release.change_gateway") as change:
            with self.assertRaises(SystemExit):restore_failed_activation(None,None,{},None,after,old,CALLER,8,SERIAL_VERSION)
            stop.assert_not_called();change.assert_not_called()

    def test_missing_budget_cycles_cannot_pass_final_acceptance(self):
        runtime={i*10:{"durationMs":1000,"main":"healthy","reserveReady":True} for i in (1,2,4,5,6,7)}
        report=runtime_budget(runtime,10)
        self.assertEqual(report["unobservedSlotsBetweenSamples"],1)
        require_runtime_budget(report)
        with self.assertRaises(SystemExit):require_runtime_budget(report,final=True)

    def test_run28_exact_serial_candidate_reused_without_publication(self):
        from reserve_auto_release import stage_serial,SERIAL_VERSION,SERIAL_SOURCE,SERIAL_PROFILE
        v={"id":SERIAL_VERSION}
        g={"id":QR_ID,"folderId":FOLDER,"status":"ACTIVE","domain":QR_HOST}
        t=timer(staged_rule(FID,CALLER,"0 0 14 12 ? 2026"))
        request=lambda *a,**k:self.fail("Unexpected cloud mutation")
        with patch("reserve_auto_release.inventory",return_value=(g,{}, {},CALLER,"manual",t)),patch("reserve_auto_release.candidate",return_value=v),patch("reserve_auto_release.serial_source",return_value=SERIAL_SOURCE),patch("reserve_auto_release.consistent_status",return_value={"telemetryFresh":False,"probeProfile":SERIAL_PROFILE}):
            self.assertEqual(stage_serial(request,None,{},None,{},None,8,lambda *a,**k:None),v)


    def test_v5_activation_requires_explicit_review_and_exact_timer(self):
        from reserve_auto_release import COMBINED_PROFILE,COMBINED_PAYLOAD
        for event,confirmation in (("push",CONFIRM),("workflow_dispatch",""),("schedule",CONFIRM)):
            with self.assertRaises(SystemExit):
                authorize({"GITHUB_EVENT_NAME":event,"AUTO_QR_ACTION":"activate-v5","AUTO_QR_CONFIRM":confirmation})
        self.assertEqual(authorize({"GITHUB_EVENT_NAME":"workflow_dispatch","AUTO_QR_ACTION":"activate-v5","AUTO_QR_CONFIRM":CONFIRM}),"activate-v5")
        rule=live_rule(CALLER,10,COMBINED_PROFILE)
        self.assertEqual(rule["timer"]["payload"],COMBINED_PAYLOAD)
        self.assertEqual(timer_kind(timer(rule,"ACTIVE"),CALLER),"live10v5")
        with self.assertRaises(SystemExit):live_rule(CALLER,5,COMBINED_PROFILE)

    def test_v5_acceptance_retains_uncertain_cycles_and_rejects_gaps(self):
        from reserve_auto_release import COMBINED_PROFILE,combined_acceptance
        source="a"*40
        status={"mode":"force_main","revision":8,"target":"main","probeProfile":COMBINED_PROFILE,
                "sampleProfile":COMBINED_PROFILE,"sourceSha":source,"telemetryFresh":True,
                "mainHealthy":True,"reserveReady":True,"sampleMain":"healthy",
                "sampleReserveReady":True,"failures":0,"sampleAt":60*60000}
        good={"durationMs":1000,"main":"healthy","reserveReady":True,"recovered":False,"sourceSha":source}
        recovered={**good,"main":"uncertain","recovered":True,"durationMs":10581}
        rows={i*10:dict(recovered if i in (1,4) else good) for i in range(1,7)}
        self.assertTrue(combined_acceptance(rows,status,8,0,source))
        self.assertEqual(runtime_budget(rows,10)["uncertainCount"],2)
        for replacement in ({**recovered,"recovered":False},{**good,"reserveReady":False},{**good,"main":"down"},{**good,"sourceSha":"b"*40}):
            self.assertFalse(combined_acceptance({**rows,20:replacement},status,8,0,source))
        self.assertFalse(combined_acceptance({**rows,20:recovered},status,8,0,source))
        self.assertFalse(combined_acceptance({**rows,50:recovered},status,8,0,source))
        self.assertFalse(combined_acceptance({k:v for k,v in rows.items() if k!=30},status,8,0,source))
        self.assertFalse(combined_acceptance(rows,{**status,"revision":9},8,0,source))
        self.assertFalse(combined_acceptance(rows,{**status,"sampleMain":"uncertain"},8,0,source))

    def test_v5_status_validates_recovered_timeout_and_uses_scheduled_budget_evidence(self):
        import json
        from reserve_auto_release import COMBINED_PROFILE,read_status
        healthy={"live":"ok","health":"ok","checkout":"ok","reserve":"form_available"}
        status={"mode":"force_main","revision":8,"target":"main","main":"healthy","mainHealthy":True,
                "reserveReady":True,"telemetryFresh":True,"healthy":0,"failures":0,"cadenceMinutes":10,
                "sampleAt":600000,"observationMs":10581,"probeProfile":COMBINED_PROFILE,"sourceSha":"a"*40,
                "sampleProfile":COMBINED_PROFILE,"sampleMain":"uncertain","sampleReserveReady":True,
                "recovered":True,"readiness":{"catalog":True,"form":True,"maintenance":True},
                "probeCodes":{"first":{**healthy,"health":"timeout","checkout":"timeout"},"second":healthy}}
        def response(s):return {"statusCode":200,"body":json.dumps({"ok":True,"status":s})}
        with patch("reserve_auto_release.invoke",return_value=response(status)):
            checked=read_status(None)
            rows={}
            self.assertTrue(record_runtime(rows,checked,0,10))
            self.assertEqual(rows[10]["main"],"uncertain")
            self.assertTrue(rows[10]["recovered"])
        for bad in ({**status,"sampleMain":"healthy"},{**status,"probeCodes":{"first":healthy,"second":healthy}},
                    {**status,"sourceSha":"invalid"},{**status,"sampleReserveReady":False}):
            with patch("reserve_auto_release.invoke",return_value=response(bad)):
                with self.assertRaises(SystemExit):read_status(None)


    def test_v5_stage_publishes_once_without_new_tag_and_reuses_exact_runtime(self):
        import tempfile
        from pathlib import Path
        import reserve_auto_release as r
        from reserve_integrated_deploy import RUNTIME
        from reserve_combined_diagnostic import PREFIX,env_for
        sha="a"*40
        env={"RESERVE_MANUAL_ROUTER":"1","EMERGENCY_ENABLED":"0","EMERGENCY_EXPECT_TEST":"1"}
        state={"mode":"force_main","revision":8,"target":"main","telemetryFresh":False,
               "probeProfile":r.COMBINED_PROFILE,"sourceSha":sha}
        common={"functionId":r.FID,"status":"ACTIVE","runtime":"nodejs22","entrypoint":"index.handler",
                "resources":{"memory":"268435456"},"executionTimeout":"60s"}
        v4={**common,"id":r.SERIAL_VERSION,"description":r.SERIAL_DESC+r.SERIAL_SOURCE,
            "serviceAccountId":RUNTIME,"environment":r.serial_env(env,r.SERIAL_SOURCE),"tags":[r.LIVE_TAG]}
        diag={**common,"id":r.DIAGNOSTIC_VERSION,"description":PREFIX+r.DIAGNOSTIC_SHA,
              "environment":env_for(r.DIAGNOSTIC_SHA),"tags":["$latest"]}
        v5={**common,"id":"z"*20,"description":r.COMBINED_DESC+sha,"serviceAccountId":RUNTIME,
            "environment":r.combined_env(env,sha),"tags":[]}
        published=False
        moved=False
        calls=[]
        fixed={"id":"y"*20,"tags":["qr-redirect","manual-qr-v4"]}
        def rows(*_):
            return [{**v4,"tags":[] if moved else [r.LIVE_TAG]},fixed,
                    {**diag,"tags":[] if published else ["$latest"]}]+([{**v5,"tags":["$latest"]+([r.LIVE_TAG] if moved else [])}] if published else [])
        def candidate(*_):return v5 if moved else v4
        def latest(*_):return {**v5,"tags":["$latest"]} if published else diag
        def request(url,payload=None,**_):
            nonlocal published,moved
            calls.append(url)
            if url==r.FUNCTIONS+"/versions":
                self.assertFalse(published)
                self.assertNotIn("tag",payload)
                self.assertEqual(payload["environment"],r.combined_env(env,sha))
                self.assertEqual(payload["description"],r.COMBINED_DESC+sha)
                published=True
                return {"id":v5["id"]}
            self.assertEqual(url,r.FUNCTIONS+"/versions/"+v5["id"]+":setTag")
            self.assertEqual(payload,{"tag":r.LIVE_TAG})
            self.assertTrue(published)
            self.assertFalse(moved)
            moved=True
            return {}
        t=timer(staged_rule(r.FID,CALLER,"0 0 14 12 ? 2026"))
        with tempfile.TemporaryDirectory() as tmp:
            bundle=Path(tmp)/"candidate.zip"
            bundle.write_bytes(b"synthetic bundle")
            with patch.object(r,"inventory",return_value=({}, {}, {}, CALLER,"manual",t)), \
                 patch.object(r,"gateway_binding",return_value=None),patch.object(r,"versions",side_effect=rows), \
                 patch.object(r,"candidate",side_effect=candidate),patch.object(r,"version",side_effect=latest), \
                 patch.object(r,"wait",side_effect=lambda _,result:result), \
                 patch.object(r,"read_status_retry",return_value=state),patch.object(r,"consistent_status",return_value=state), \
                 patch.object(r,"invoke",return_value={"statusCode":401}):
                self.assertEqual(r.stage_combined(request,None,{"GITHUB_SHA":sha},bundle,env,None,8,lambda *a,**k:None),v5)
                self.assertEqual(len(calls),2)
                self.assertEqual(r.stage_combined(request,None,{"GITHUB_SHA":sha},bundle,env,None,8,lambda *a,**k:None),v5)
                self.assertEqual(len(calls),2)
                with self.assertRaises(SystemExit):
                    r.stage_combined(request,None,{"GITHUB_SHA":"b"*40},bundle,env,None,8,lambda *a,**k:None)
                self.assertEqual(len(calls),2)
