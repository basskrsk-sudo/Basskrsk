import datetime as dt
import unittest
from reserve_auto_trial import schedule,trial_rule,exact_trial,summarize,COUNT,PAYLOAD,six_slots,paused_reset_allowed,restore_bootstrap,disposable_rule,disposable_matches,DISPOSABLE_PREFIX,DISPOSABLE_PURPOSE
from reserve_auto_stage_guard import rule as bootstrap_rule
import copy
from unittest.mock import patch
from reserve_auto_stage_guard import NAME,PURPOSE
from reserve_rollout_preflight import FOLDER
FID="a"*20; CALLER="b"*20; ID="c"*20; TAG="auto-qr-trial-"+"d"*12

class Tests(unittest.TestCase):
    def test_calendar_bounded_and_contiguous(self):
        for now in (dt.datetime(2026,12,12,8,2,tzinfo=dt.timezone.utc),dt.datetime(2026,12,31,23,52,tzinfo=dt.timezone.utc)):
            start,cron=schedule(now)
            self.assertGreaterEqual((start-now).total_seconds(),180)
            self.assertNotIn("*",cron)
            self.assertEqual(len(cron.split()[0].split(",")),COUNT)
            self.assertLessEqual(start.minute,54)
            self.assertEqual(cron.split()[-1],str(start.year))
    def test_timer_readback(self):
        _,cron=schedule(dt.datetime(2026,12,12,8,2,tzinfo=dt.timezone.utc))
        t={"name":NAME,"folderId":FOLDER,"id":ID,"labels":{"project":"hvostmarket","purpose":PURPOSE},"status":"ACTIVE","rule":trial_rule(FID,CALLER,TAG,cron)}
        self.assertTrue(exact_trial(t,FID,CALLER,TAG,cron,ID))
        self.assertFalse(exact_trial(t,FID,CALLER,TAG,"* * * * ? *",ID))
        self.assertFalse(exact_trial(t,FID,CALLER,TAG,cron,"e"*20))
        t["rule"]["timer"]["invokeFunction"]["functionTag"]="$latest"
        self.assertFalse(exact_trial(t,FID,CALLER,TAG,cron,ID))
    def test_real_samples_not_simulated_or_gaps(self):
        start,_=schedule(dt.datetime(2026,12,12,8,2,tzinfo=dt.timezone.utc))
        first=int(start.timestamp()//60)
        rows=[{"slot":first+i,"main":"healthy","reserveReady":True,"durationMs":3000,"readiness":{"form":True,"catalog":True,"maintenance":True}} for i in range(COUNT)]
        self.assertFalse(summarize(rows[:-1],start)["complete"])
        self.assertTrue(summarize(rows,start)["complete"])
        self.assertEqual(summarize(rows,start)["projectedHandlerGiBHours30dAtMean"],9)
        with self.assertRaises(SystemExit):summarize(rows+[rows[0]],start)
        rows[0]["readiness"]["catalog"]=False
        with self.assertRaises(SystemExit):summarize(rows,start)
        rows[0]["reserveReady"]=False
        report=summarize(rows,start)
        self.assertTrue(report["complete"])
        self.assertFalse(report["allReserveReady"])
        self.assertEqual(report["notReadyCounts"],{"form":0,"catalog":1,"maintenance":0})

    def test_exact_calendar_equivalence_only(self):
        expected="25,26,27,28,29,30 2 12 12 ? 2026"
        self.assertEqual(six_slots(expected),six_slots("25-30 02 12 DEC ? 2026"))
        for bad in ("25-31 2 12 12 ? 2026","25-30 2 12 12 ? *","25-30 2 12 12 * 2026","25,25,26,27,28,29 2 12 12 ? 2026","25-30 2 12 12 ? 2027"):
            self.assertNotEqual(six_slots(expected),six_slots(bad))

    def test_restore_only_confirmed_paused_target(self):
        _,cron=schedule(dt.datetime(2026,12,12,8,2,tzinfo=dt.timezone.utc))
        row={"name":NAME,"folderId":FOLDER,"id":ID,"labels":{"project":"hvostmarket","purpose":PURPOSE},"status":"PAUSED","rule":trial_rule(FID,CALLER,TAG,cron)}
        row["rule"]["timer"]["cronExpression"]="* * * * ? *"
        self.assertFalse(exact_trial(row,FID,CALLER,TAG,cron,ID))
        self.assertTrue(paused_reset_allowed(row,FID,CALLER,TAG,ID))
        wanted=bootstrap_rule(FID,CALLER,"0 0 14 12 ? 2026")
        path="fixed-test-path"
        calls=[]
        def get(url):return copy.deepcopy(row)
        def request(url,data,label,method=None):
            calls.append((url,method,data))
            row["rule"]=copy.deepcopy(data["rule"])
            return {"done":True}
        with patch("reserve_auto_trial.wait",lambda get,op:op):
            restore_bootstrap(request,get,path,copy.deepcopy(row),FID,CALLER,TAG,cron,ID,wanted)
        self.assertEqual(calls,[(path,"PATCH",{"updateMask":"rule","rule":wanted})])
        self.assertEqual(row["rule"],wanted)
        row["rule"]=trial_rule(FID,CALLER,TAG,"* * * * ? *");row["status"]="ACTIVE"
        with self.assertRaises(SystemExit):
            restore_bootstrap(request,get,path,copy.deepcopy(row),FID,CALLER,TAG,cron,ID,wanted)
        self.assertEqual(len(calls),1)

    def test_disposable_rule_fixed_target_and_actual_trigger_evidence(self):
        start,cron=schedule(dt.datetime(2026,12,12,8,2,tzinfo=dt.timezone.utc))
        name=DISPOSABLE_PREFIX+"e"*12
        test_id="f"*32
        t={"name":name,"folderId":FOLDER,"id":ID,"labels":{"project":"hvostmarket","purpose":DISPOSABLE_PURPOSE},"status":"ACTIVE","rule":disposable_rule(FID,CALLER,TAG,cron,test_id)}
        self.assertTrue(disposable_matches(t,name,ID,FID,CALLER,TAG,cron,test_id))
        self.assertFalse(disposable_matches(t,name,ID,FID,CALLER,TAG,cron,"0"*32))
        t["rule"]["timer"]["invokeFunction"]["functionTag"]="qr-redirect"
        self.assertFalse(disposable_matches(t,name,ID,FID,CALLER,TAG,cron,test_id))
        first=int(start.timestamp()//60)
        rows=[{"slot":first+i,"main":"healthy","reserveReady":True,"durationMs":3000,"readiness":{"form":True,"catalog":True,"maintenance":True},"triggerId":ID} for i in range(COUNT)]
        self.assertTrue(summarize(rows,start,ID)["complete"])
        rows[0]["triggerId"]="z"*20
        with self.assertRaises(SystemExit):summarize(rows,start,ID)
