import copy
import datetime as dt
import json
import unittest
from unittest.mock import patch
import reserve_auto_release as r
import reserve_v6_activation as v
from reserve_auto_stage import STAGE_PURPOSE
from reserve_rollout_preflight import FOLDER

CALLER="b"*20
SOURCE="a"*40
BASE=1800000000000

def state(at=BASE,**fields):
    return {"mode":"force_main","revision":8,"target":"main","main":"healthy","mainHealthy":True,"reserveReady":True,"telemetryFresh":True,"healthy":6,"failures":0,"cadenceMinutes":3,"probeProfile":r.WARM_PROFILE,"sourceSha":SOURCE,"sampleAt":at,"observationMs":1400,"sampleProfile":r.WARM_PROFILE,"sampleMain":"healthy","sampleReserveReady":True,"warmFallback":False,"readiness":{"form":True,"catalog":True,"maintenance":True},"probeCodes":{"first":{"live":"ok","health":"ok","checkout":"ok","reserve":"form_available"},"second":None},**fields}

def timer(rule,status="PAUSED"):
    return {"id":r.LIVE_TRIGGER,"name":r.STAGE_NAME,"folderId":FOLDER,"labels":{"project":"hvostmarket","purpose":STAGE_PURPOSE},"status":status,"rule":rule}

class TestV6Activation(unittest.TestCase):
    def test_explicit_whole_account_review(self):
        for event,confirmation in (("push",r.WARM_CONFIRM),("workflow_dispatch",r.CONFIRM),("workflow_dispatch","")):
            with self.assertRaises(SystemExit):r.authorize({"GITHUB_EVENT_NAME":event,"AUTO_QR_ACTION":"activate-v6","AUTO_QR_CONFIRM":confirmation})
        self.assertEqual(r.authorize({"GITHUB_EVENT_NAME":"workflow_dispatch","AUTO_QR_ACTION":"activate-v6","AUTO_QR_CONFIRM":r.WARM_CONFIRM}),"activate-v6")

    def test_finite_exact_six_and_three_minute_schedule(self):
        for now in (dt.datetime(2026,12,15,12,0,tzinfo=dt.timezone.utc),dt.datetime(2026,12,15,23,48,tzinfo=dt.timezone.utc)):
            cron,slots=v.finite_schedule(now)
            self.assertEqual(len(slots),6)
            self.assertGreaterEqual(slots[0]-now.timestamp()*1000,360000)
            self.assertEqual([b-a for a,b in zip(slots,slots[1:])],[180000]*5)
            self.assertEqual(r.timer_kind(timer(v.finite_rule(CALLER,cron)),CALLER),"finite3v6")
            self.assertEqual(r.timer_kind(timer(r.live_rule(CALLER,3,r.WARM_PROFILE),"ACTIVE"),CALLER),"live3v6")
        for cron in ("*/3 * * * ? *","0,3,6,9,12,15 1 1 1 ? *","1,4,7,10,13,16 1 1 1 ? 2027","0,3,6,9,12,18 1 1 1 ? 2027"):
            self.assertIsNone(r.finite_warm_slots(cron))
        wrong=v.finite_rule(CALLER,v.finite_schedule(dt.datetime(2026,12,15,tzinfo=dt.timezone.utc))[0])
        wrong["timer"]["invokeFunction"]["functionTag"]="$latest"
        self.assertEqual(r.timer_kind(timer(wrong),CALLER),"unknown")
        self.assertFalse(r.every_three_minutes("1/3 * * * ? *"))

    def test_runtime_evidence_and_budget_fail_closed(self):
        good=state()
        with patch.object(r,"invoke",return_value={"statusCode":200,"body":json.dumps({"ok":True,"status":good})}):
            checked=r.read_status(None)
        row=v.sample_status(checked,8,SOURCE,BASE)
        self.assertEqual(row["durationBeforeStateWriteMs"],1400)
        for changes in ({"sampleAt":BASE-180000},{"revision":9},{"sourceSha":"c"*40},{"sampleReserveReady":False},{"warmFallback":True},{"telemetryFresh":False},{"sampleMain":"uncertain"}):
            with self.assertRaises(SystemExit):v.sample_status({**checked,**changes},8,SOURCE,BASE)
        rows={}
        v.remember(rows,row);v.remember(rows,row)
        self.assertEqual(len(rows),1)
        with self.assertRaises(SystemExit):v.remember(rows,{**row,"durationBeforeStateWriteMs":2000})
        self.assertTrue(v.budget([row]*6)["withinTarget"])
        self.assertFalse(v.budget([{**row,"durationBeforeStateWriteMs":12000}]*6)["withinTarget"])

    def test_incomplete_or_wrong_v6_diagnostics_rejected(self):
        for patch_fields in ({"sourceSha":"bad"},{"sampleProfile":"combined-v5"},{"probeCodes":{"first":{},"second":None}},{"sampleReserveReady":False},{"warmFallback":True},{"failures":3}):
            with patch.object(r,"invoke",return_value={"statusCode":200,"body":json.dumps({"ok":True,"status":state(**patch_fields)})}):
                with self.assertRaises(SystemExit):r.read_status(None)

    def test_bundle_missing_stops_before_publish(self):
        with self.assertRaises(SystemExit):v.verify_bundle(None)

    def test_runtime_shape_exact_and_legacy_compatible(self):
        from reserve_auto_stage import DESC_PREFIX
        from reserve_integrated_deploy import RUNTIME
        base={"RESERVE_MANUAL_ROUTER":"1","EMERGENCY_ENABLED":"0","EMERGENCY_EXPECT_TEST":"1"}
        env=r.warm_env(base,SOURCE)
        row={"functionId":r.FID,"id":"e"*20,"status":"ACTIVE","description":r.WARM_DESC+SOURCE,"runtime":"nodejs22","entrypoint":"index.handler","serviceAccountId":RUNTIME,"resources":{"memory":"268435456"},"executionTimeout":"60s","environment":env}
        self.assertEqual(r.warm_source(row,base),SOURCE)
        self.assertIsNone(r.warm_source({**row,"environment":{**env,"RESERVE_AUTO_CADENCE_MINUTES":"5"}},base))
        self.assertIsNone(r.warm_source({**row,"environment":{**env,"RESERVE_AUTO_REQUEST_PROBE":"1"}},base))

if __name__=="__main__":unittest.main()
