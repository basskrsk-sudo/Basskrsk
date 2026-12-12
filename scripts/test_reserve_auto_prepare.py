import datetime as dt
import copy
import unittest
from reserve_auto_stage_guard import NAME,PURPOSE,PAYLOAD,TAG,finite_single_cron,single_date,rule,matches,safe_references
from reserve_auto_prepare import proposal,tag_capacity,dns_inventory,release,STATUS_PATH,digest
from reserve_manual_deploy import OLD,NEW,EXT,ANY,extend,TAG as MANUAL_TAG
from reserve_rollout_preflight import FOLDER,QR_HOST
from reserve_domain_readiness import fqdn

FID="a"*20
CALLER="b"*20
CANDIDATE="auto-qr-v1-"+"c"*12
def old_spec():
    operation={"responses":{"302":{"description":"Redirect"}},"x-yc-apigateway-integration":{"type":"cloud_functions","function_id":FID,"tag":"qr-redirect","service_account_id":CALLER,"payload_format_version":"1.0"}}
    return {"openapi":"3.0.0","info":{"title":"QR","version":"1"},"paths":{p:{ANY:copy.deepcopy(operation)} for p in OLD}}
def timer(status="PAUSED"):
    return {"name":NAME,"folderId":FOLDER,"id":"d"*20,"labels":{"project":"hvostmarket","purpose":PURPOSE},"rule":rule(FID,CALLER,"0 0 14 12 ? 2026"),"status":status}

class Tests(unittest.TestCase):
    def test_calendar_bootstrap_never_repeats(self):
        for now in [dt.datetime(2026,12,11,23,59,tzinfo=dt.timezone.utc),dt.datetime(2026,12,31,tzinfo=dt.timezone.utc)]:
            c=finite_single_cron(now);self.assertTrue(single_date(c));self.assertNotIn("*",c)
        for c in ["* * * * ? *","0/1 * * * ? *","0 0 1,2 12 ? 2026","0 0 30 2 ? 2026","0 0 1 12 ? 2026,2027","0 0 1 12 ? *","0 0 1 12 ?"]:
            self.assertFalse(single_date(c))
    def test_exact_paused_identity(self):
        t=timer();self.assertTrue(matches(t,FID,CALLER));self.assertTrue(safe_references([t],FID,CALLER))
        for bad in [timer("ACTIVE"),{**t,"id":"unknown"},{**t,"name":"other"},{**t,"labels":{"purpose":PURPOSE}}]:
            self.assertFalse(matches(bad,FID,CALLER));self.assertFalse(safe_references([bad],FID,CALLER))
        for key,value in [("cronExpression","* * * * ? *"),("payload","reserve-auto-minute-v1")]:
            b=copy.deepcopy(t);b["rule"]["timer"][key]=value;self.assertFalse(matches(b,FID,CALLER))
        b=copy.deepcopy(t);b["rule"]["timer"]["invokeFunction"]["functionTag"]="$latest";self.assertFalse(matches(b,FID,CALLER))
        self.assertFalse(safe_references([t,t],FID,CALLER));self.assertTrue(safe_references([],FID,CALLER))
    def test_proposed_spec_does_not_change_incident_paths_or_mutate_input(self):
        before=extend(old_spec(),FID,MANUAL_TAG);saved=copy.deepcopy(before)
        after=proposal(before,FID,CANDIDATE)
        self.assertEqual(before,saved);self.assertNotEqual(digest(before),digest(after))
        self.assertEqual(set(after["paths"]),OLD|NEW|{STATUS_PATH})
        for p in OLD:self.assertEqual(before["paths"][p],after["paths"][p])
        for p in NEW:
            for method,op in after["paths"][p].items():
                expected=copy.deepcopy(before["paths"][p][method]);expected[EXT]["tag"]=CANDIDATE;self.assertEqual(op,expected)
        self.assertEqual(set(after["paths"][STATUS_PATH]),{"get"})
        self.assertEqual(after["paths"][STATUS_PATH]["get"][EXT]["tag"],CANDIDATE)
        bad=copy.deepcopy(before);bad["paths"]["/q"]["get"][EXT]["tag"]="$latest"
        with self.assertRaises(SystemExit):proposal(bad,FID,CANDIDATE)
    def test_tag_quota_conservative_no_overwrite(self):
        rows=[{"functionId":FID,"tags":["$latest",MANUAL_TAG,"qr-redirect"]}]
        self.assertTrue(tag_capacity(rows,FID,CANDIDATE)["freeForCandidate"])
        rows[0]["tags"]+=["t"+str(i) for i in range(7)]
        self.assertFalse(tag_capacity(rows,FID,CANDIDATE)["freeForCandidate"])
        self.assertTrue(tag_capacity(rows,FID,MANUAL_TAG)["candidateExists"])
        rows[0]["tags"].append(MANUAL_TAG)
        with self.assertRaises(SystemExit):tag_capacity(rows,FID,CANDIDATE)
    def test_authoritative_dns_required_not_cache(self):
        def look(name,typ,server=None):
            if typ=="NS":return {"values":{"ns1.reg.ru.","ns2.reg.ru."},"ttl":300}
            if typ=="A":return {"values":{"45.144.220.143" if server else "185.147.26.234"},"ttl":300}
            return {"values":{fqdn(QR_HOST)},"ttl":300}
        r=dns_inventory(look)
        self.assertTrue(r["oldPointsToDeploya"]);self.assertTrue(r["newPointsToGateway"])
        self.assertEqual(r["oldA"]["public"]["values"],["185.147.26.234"])
        def conflict(name,typ,server=None):
            if typ=="A" and server=="ns2.reg.ru.":return {"values":{"185.147.26.234"},"ttl":300}
            return look(name,typ,server)
        self.assertFalse(dns_inventory(conflict)["oldPointsToDeploya"])
    def test_release_stable_and_bound_to_commit(self):
        self.assertEqual(release({"GITHUB_SHA":"c"*40})[0],CANDIDATE)
        with self.assertRaises(SystemExit):release({"GITHUB_SHA":"abc"})
