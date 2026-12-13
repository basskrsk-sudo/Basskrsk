import copy
import datetime as dt
import io
import json
import subprocess
from contextlib import redirect_stdout
import tempfile
import unittest
from pathlib import Path
from reserve_auto_recovery import classify,safe_readback,refresh_catalog,safe_catalog_failure,saved_catalog,FID,TRIGGER_ID,FAILED_TAG,FAILED_CRON,ORIGINAL_CRON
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
            with self.assertRaises(SystemExit):refresh_catalog("test",base,base,runner=fail,publisher=lambda *a:self.fail("must not publish"),previous=lambda *a,**k:{"verified":False})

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

    def test_collection_diagnostic_and_retained_catalog_without_retry_or_publication(self):
        with tempfile.TemporaryDirectory() as d:
            base=Path(d);(base/"scripts").mkdir();(base/"scripts/build-emergency-payment.cjs").touch()
            calls=[]
            def run(args,**kw):
                calls.append(args[2])
                kw["stderr"].write(b"Catalog diagnostic: products http_503\n")
                raise subprocess.CalledProcessError(1,args)
            def retained(*a,**kw):
                calls.append("readback")
                return {"verified":True,"ageMinutes":30,"withinAutoCatalogLimit":True,"points":10,"variants":34}
            out=io.StringIO()
            with redirect_stdout(out),self.assertRaises(SystemExit):
                refresh_catalog("test",base,base,runner=run,publisher=lambda *a:self.fail("must not publish"),previous=retained)
            self.assertEqual(calls,["--snapshot","readback"])
            self.assertIn('"reason": "http_503"',out.getvalue())
            self.assertIn('"stage": "products"',out.getvalue())
            self.assertIn('"ageMinutes": 30',out.getvalue())
        err=subprocess.CalledProcessError(1,["node"])
        self.assertEqual(safe_catalog_failure(err,b"secret\nCatalog diagnostic: points http_503","collection"),{"stage":"collection","reason":"unclassified"})
        self.assertEqual(safe_catalog_failure(subprocess.TimeoutExpired(["node"],60),b"secret","collection")["reason"],"process_timeout")

    def test_saved_catalog_private_only_readback_and_readiness_limits(self):
        from reserve_catalog_sync import META,OBJECT,BUCKET
        now=dt.datetime(2026,12,12,12,tzinfo=dt.timezone.utc)
        with tempfile.TemporaryDirectory() as d:
            base=Path(d);calls=[]
            def check(age,private=True,valid=True):
                calls.clear()
                raw=json.dumps({"createdAt":(now-dt.timedelta(seconds=age)).isoformat(),"points":[{"name":"private"}],"variants":[{"name":"private"}]}).encode()
                def get(method,url,iam):
                    self.assertEqual(method,"GET");calls.append(url)
                    return (200,{},json.dumps({"name":BUCKET,"folderId":FOLDER,"anonymousAccessFlags":{"read":not private}}).encode()) if url==META else (200,{},raw)
                def run(args,**kw):
                    self.assertEqual(args[2],"--validate-snapshot");self.assertEqual(Path(args[3]).read_bytes(),raw);calls.append("validate")
                    if not valid:raise subprocess.CalledProcessError(1,args)
                return saved_catalog("test",base/"script",base,base,runner=run,request=get,now=now)
            self.assertEqual(check(1800),{"verified":True,"ageMinutes":30,"withinAutoCatalogLimit":True,"points":1,"variants":1})
            self.assertEqual(calls,[META,OBJECT,"validate"])
            self.assertFalse(check(13*3600)["withinAutoCatalogLimit"])
            self.assertFalse(check(15*86400)["verified"])
            self.assertFalse(check(100,private=False)["verified"])
            self.assertEqual(calls,[META])
            self.assertFalse(check(100,valid=False)["verified"])


    def test_preactivation_catalog_recent_or_one_verified_refresh(self):
        from reserve_auto_recovery import ensure_fresh_catalog
        with tempfile.TemporaryDirectory() as d:
            base=Path(d);(base/"scripts").mkdir();(base/"scripts/build-emergency-payment.cjs").touch()
            calls=[]
            good={"verified":True,"withinAutoCatalogLimit":True,"ageMinutes":30}
            stale={**good,"ageMinutes":720}
            def refresh(*a):calls.append("refresh")
            self.assertFalse(ensure_fresh_catalog("test",base,base,previous=lambda *a:good,refresh=refresh)["refreshed"])
            self.assertEqual(calls,[])
            values=iter([stale,good])
            self.assertTrue(ensure_fresh_catalog("test",base,base,previous=lambda *a:next(values),refresh=refresh)["refreshed"])
            self.assertEqual(calls,["refresh"])
            with self.assertRaises(SystemExit):
                ensure_fresh_catalog("test",base,base,previous=lambda *a:stale,refresh=refresh)
            self.assertEqual(calls,["refresh","refresh"])
