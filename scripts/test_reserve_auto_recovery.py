import copy
import subprocess
import tempfile
import unittest
from pathlib import Path
from reserve_auto_recovery import classify,safe_readback,refresh_catalog,FID,TRIGGER_ID,FAILED_TAG,FAILED_CRON,ORIGINAL_CRON
from reserve_auto_stage_guard import NAME,PURPOSE,rule
from reserve_auto_trial import trial_rule
from reserve_rollout_preflight import FOLDER
CALLER="b"*20

def fixture(timer,status="PAUSED"):
    return {"id":TRIGGER_ID,"name":NAME,"folderId":FOLDER,"labels":{"project":"hvostmarket","purpose":PURPOSE},"status":status,"rule":timer}
class Tests(unittest.TestCase):
    def test_only_exact_interrupted_trigger_is_recoverable(self):
        t=fixture(trial_rule(FID,CALLER,FAILED_TAG,FAILED_CRON),"ACTIVE")
        self.assertEqual(classify(t,CALLER),"failed_trial_active")
        t["rule"]["timer"]["cronExpression"]="25-30 2 12 DEC ? 2026"
        self.assertEqual(classify(t,CALLER),"failed_trial_active")
        for field,value in (("id","c"*20),("status","OTHER"),("folderId","d"*20)):
            bad={**t,field:value};self.assertEqual(classify(bad,CALLER),"unexpected")
        for field,value in (("cronExpression","* * * * ? *"),("payload","unknown")):
            bad=copy.deepcopy(t);bad["rule"]["timer"][field]=value;self.assertEqual(classify(bad,CALLER),"unexpected")
        bad=copy.deepcopy(t);bad["rule"]["timer"]["invokeFunction"]["functionTag"]="$latest"
        self.assertEqual(classify(bad,CALLER),"unexpected")
        self.assertFalse(safe_readback(bad,CALLER)["knownTag"])
        self.assertEqual(classify(fixture(rule(FID,CALLER,ORIGINAL_CRON)),CALLER),"bootstrap_paused")
    def test_catalog_refresh_no_fallback(self):
        with tempfile.TemporaryDirectory() as d:
            base=Path(d);(base/"scripts").mkdir();(base/"scripts/build-emergency-payment.cjs").touch()
            calls=[]
            def run(args,**kw):
                calls.append(args[2])
                if args[2]=="--snapshot":kw["stdout"].write(b'{}')
            def publish(iam,folder,path):
                self.assertEqual(folder,FOLDER);self.assertEqual(path.read_bytes(),b'{}');calls.append("publish")
            refresh_catalog("test",base,base,runner=run,publisher=publish)
            self.assertEqual(calls,["--snapshot","--validate-snapshot","publish"])
            def fail(*a,**kw):raise subprocess.CalledProcessError(1,a[0])
            with self.assertRaises(SystemExit):refresh_catalog("test",base,base,runner=fail,publisher=lambda *a:self.fail("must not publish"))

    def test_only_known_paused_target_can_reset_unexpected_rule(self):
        t=fixture(trial_rule(FID,CALLER,FAILED_TAG,FAILED_CRON))
        t["rule"]["timer"]["cronExpression"]="25-30 2 12 12 ? *"
        self.assertEqual(classify(t,CALLER),"known_paused_reset")
        self.assertTrue(safe_readback(t,CALLER)["pausedResetAllowed"])
        self.assertFalse(safe_readback(t,CALLER)["trialRuleChecks"]["schedule"])
        self.assertEqual(classify({**t,"status":"ACTIVE"},CALLER),"unexpected")
        for field,value in (("id","c"*20),("folderId","d"*20),("labels",{}),("name","other")):
            self.assertEqual(classify({**t,field:value},CALLER),"unexpected")
        for field,value in (("functionTag","$latest"),("functionId","e"*20),("serviceAccountId","e"*20),("deadLetterQueue",{"queueId":"other"})):
            bad=copy.deepcopy(t);bad["rule"]["timer"]["invokeFunction"][field]=value
            self.assertEqual(classify(bad,CALLER),"unexpected")
        bad=copy.deepcopy(t);bad["rule"]["timer"]["payload"]="reserve-auto-minute-bootstrap-v1"
        self.assertEqual(classify(bad,CALLER),"unexpected")

    def test_exact_mixed_paused_unchanged_target_only(self):
        t=fixture(trial_rule(FID,CALLER,FAILED_TAG,FAILED_CRON))
        t["rule"]["timer"]["invokeFunction"]["functionTag"]="qr-redirect"
        self.assertEqual(classify(t,CALLER),"known_mixed_paused")
        self.assertEqual(classify({**t,"status":"ACTIVE"},CALLER),"unexpected")
        t["rule"]["timer"]["cronExpression"]="* * * * ? *"
        self.assertEqual(classify(t,CALLER),"unexpected")
