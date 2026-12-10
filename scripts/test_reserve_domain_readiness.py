import datetime as dt
import unittest
from reserve_domain_readiness import *


class Tests(unittest.TestCase):
    def test_dns_requires_authoritative_answer_and_distinguishes_empty(self):
        r=ROOTS[0]+"."
        def text(flags="qr aa rd",status="NOERROR",answer=""):
            return ";; ->>HEADER<<- opcode: QUERY, status: "+status+", id: 1\n;; flags: "+flags+"; QUERY: 1, ANSWER: 1\n"+answer
        self.assertEqual(parse_dns(text(answer=r+" 300 IN A 192.0.2.1"),r,"A",True),{"values":{"192.0.2.1"},"ttl":300})
        self.assertIsNone(parse_dns(text(flags="qr rd"),r,"A",True))
        self.assertIsNone(parse_dns(text(status="SERVFAIL"),r,"A",True))
        self.assertEqual(parse_dns(text(status="NXDOMAIN"),r,"AAAA",True),{"values":set(),"ttl":None})
        self.assertEqual(parse_dns(text(answer=r+" 60 IN TXT \"a b\" \"c\""),r,"TXT",True)["values"],{"a bc"})

    def test_parity_never_claims_full_export(self):
        root=ROOTS[0];r=fqdn(root)
        keys=known_keys(root);records={key:{"values":set(),"ttl":None} for key in keys}
        records[(r,"A")]={"values":{"192.0.2.1"},"ttl":60}
        records[("_amvera."+r,"TXT")]={"values":{"private-verification-value"},"ttl":60}
        obs={"records":records,"agreement":True}
        z={(r,"A"):{"192.0.2.1"},("_amvera."+r,"TXT"):{"private-verification-value"}}
        good=compare(root,obs,z)
        self.assertTrue(good["knownRecordParity"])
        self.assertFalse(good["fullRegistrarExportVerified"])
        z.pop(("_amvera."+r,"TXT"))
        bad=compare(root,obs,z)
        self.assertFalse(bad["knownRecordParity"])
        self.assertEqual(bad["missingKnown"],[{"name":"_amvera","type":"TXT"}])
        self.assertNotIn("private-verification-value",json.dumps(bad))
        records[(r,"MX")]=None
        self.assertFalse(compare(root,obs,z)["knownRecordParity"])

    def test_authoritative_disagreement_blocks_readiness(self):
        root=ROOTS[0];r=fqdn(root)
        ns={"ns1.example.net.","ns2.example.net."}
        def lookup(name,typ,server=None):
            if typ=="NS":return {"values":ns,"ttl":300}
            if name==r and typ=="A":return {"values":{"192.0.2.1" if server=="ns1.example.net." else "192.0.2.2"},"ttl":60}
            return {"values":set(),"ttl":None}
        out=authoritative(root,lookup)
        self.assertFalse(out["agreement"])
        self.assertIsNone(out["records"][(r,"A")])

    def test_exact_root_certificate_not_wildcard_or_expiring(self):
        now=dt.datetime(2026,12,10,tzinfo=dt.timezone.utc);root=ROOTS[0]
        c={"id":"a"*20,"folderId":FOLDER,"domains":[root],"status":"ISSUED","notAfter":"2027-01-10T00:00:00Z"}
        self.assertTrue(certificates([c],root,now)["usable"])
        self.assertFalse(certificates([{**c,"domains":["*."+root]}],root,now)["usable"])
        self.assertFalse(certificates([{**c,"notAfter":"2026-12-11T00:00:00Z"}],root,now)["usable"])
        self.assertFalse(certificates([{**c,"status":"VALIDATING"}],root,now)["usable"])

    def test_wildcard_record_preserved(self):
        root=ROOTS[0]
        self.assertIn(("*."+root+".","A"),zone_records([{"name":"*."+root+".","type":"A","data":["192.0.2.1"]}],root))
