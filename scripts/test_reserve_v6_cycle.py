import unittest
from unittest.mock import patch
import reserve_v6_cycle as v

class TestV6Cycle(unittest.TestCase):
    def setUp(self):
        self.source="a"*40;self.sha="b"*64
        self.db={v.DB_KEYS[0]:"grpcs://ydb.serverless.yandexcloud.net:2135",v.DB_KEYS[1]:"/ru-central1/"+"c"*20+"/etn61avdo771bma82st2",v.DB_KEYS[2]:"hvostmarket-reserve-catalog-b1ga2ubagm7oghmjb5i1"}
        self.start=1800000000000
        self.env=v.trial_env(self.db,self.source,self.sha,"d"*32,self.start)
    def test_explicit_gate_and_exact_version(self):
        good={"GITHUB_EVENT_NAME":"workflow_dispatch","AUTO_QR_ACTION":v.ACTION,"AUTO_QR_CONFIRM":v.CONFIRM,"GITHUB_SHA":self.source}
        self.assertEqual(v.authorize(good),self.source)
        for key in ("GITHUB_EVENT_NAME","AUTO_QR_ACTION","AUTO_QR_CONFIRM","GITHUB_SHA"):
            with self.assertRaises(SystemExit):v.authorize({**good,key:""})
        row={"functionId":v.FID,"id":"e"*20,"status":"ACTIVE","tags":[v.TAG],"description":v.PREFIX+self.sha,"runtime":"nodejs22","entrypoint":"index.handler","serviceAccountId":v.RUNTIME,"resources":{"memory":"268435456"},"executionTimeout":"60s","environment":self.env}
        self.assertTrue(v.exact_trial(row,self.env,self.sha))
        for k,value in (("tags",[v.TAG,"auto-qr-live-v1"]),("serviceAccountId","other"),("environment",{**self.env,"EMERGENCY_MAX_BOT_TOKEN":"test"})):
            self.assertFalse(v.exact_trial({**row,k:value},self.env,self.sha))
    def test_six_real_slot_times_and_late_delivery_rejected(self):
        clock=[self.start/1000-60];calls=[];saved=[]
        def sleep(s):clock[0]+=s
        def probe(i):calls.append((i,int(clock[0]*1000)));return {"reserveReady":True}
        rows=v.collect(self.start,lambda:None,probe,lambda r:saved.append(len(r)),clock=lambda:clock[0],sleep=sleep)
        self.assertEqual(len(rows),6)
        self.assertEqual(calls,[(i,self.start+i*v.STEP) for i in range(6)])
        self.assertEqual(saved,[1,2,3,4,5,6])
        clock[0]=self.start/1000+76
        with self.assertRaises(SystemExit):v.collect(self.start,lambda:None,lambda _:self.fail("late call"),lambda _:None,clock=lambda:clock[0],sleep=sleep)
    def test_measurement_identity_readiness_and_fallback_are_not_fabricated(self):
        body={"profile":v.PROFILE,"sourceSha":self.source,"bundleSha256":self.sha,"testId":self.env["RESERVE_V6_TRIAL_ID"],"slot":0,"at":self.start,"durationMs":1700,"main":"healthy","reserveReady":True,"readiness":{"form":True,"catalog":True,"maintenance":True},"warmFallback":False,"probeCodes":{"first":{"live":"ok","health":"ok","checkout":"ok","reserve":"form_available"},"second":None}}
        self.assertEqual(v.sample(body,self.env,self.sha,0,self.start)["durationMs"],1700)
        for patch in ({"sourceSha":"wrong"},{"durationMs":60001},{"at":self.start+1},{"reserveReady":False},{"warmFallback":True}):
            with self.assertRaises(SystemExit):v.sample({**body,**patch},self.env,self.sha,0,self.start)
    def test_no_cloud_calls_without_confirmation(self):
        with self.assertRaises(SystemExit):
            v.run(lambda *a,**k:self.fail("unexpected cloud call"),{},None,None)
    def test_unready_slot_stops_finite_run(self):
        clock=[self.start/1000];calls=[]
        def probe(i):calls.append(i);return {"reserveReady":False}
        with self.assertRaises(SystemExit):
            v.collect(self.start,lambda:None,probe,lambda _:None,clock=lambda:clock[0],sleep=lambda s:clock.__setitem__(0,clock[0]+s))
        self.assertEqual(calls,[0])

    def test_maintenance_evidence_must_match_real_readiness_and_bounded_retry(self):
        body={"profile":v.PROFILE,"sourceSha":self.source,"bundleSha256":self.sha,"testId":self.env["RESERVE_V6_TRIAL_ID"],"slot":0,"at":self.start,"durationMs":1700,"main":"healthy","reserveReady":True,"readiness":{"form":True,"catalog":True,"maintenance":True},"warmFallback":False,"probeCodes":{"first":{"live":"ok","health":"ok","checkout":"ok","reserve":"form_available"},"second":None}}
        good={"first":"in_progress","final":"ready","retried":True,"ready":True}
        self.assertEqual(v.sample({**body,"maintenanceEvidence":good},self.env,self.sha,0,self.start)["maintenanceEvidence"],good)
        for changes in ({"first":"poll_failed"},{"ready":False},{"retried":False},{"final":"stale"}):
            with self.assertRaises(SystemExit):v.sample({**body,"maintenanceEvidence":{**good,**changes}},self.env,self.sha,0,self.start)
