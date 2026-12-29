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


    def test_qr_dns_distinguishes_absent_correct_and_conflicting_records(self):
        ns={"ns1.example.net.","ns2.example.net."}
        def lookup_for(cname=None,a=None,conflict=False):
            def lookup(name,typ,server=None):
                if typ=="NS":return {"values":ns,"ttl":300}
                if conflict and name==QR_NAME and typ=="CNAME" and server=="ns2.example.net.":return {"values":{"different.example.net."},"ttl":60}
                value=cname if (name,typ)==(QR_NAME,"CNAME") else a if (name,typ)==(QR_NAME,"A") else None
                if (name,typ)==(QR_CHALLENGE,"TXT"):value="private-test-value"
                return {"values":{value} if value else set(),"ttl":60}
            return lookup
        self.assertEqual(qr_dns(lookup_for())["state"],"absent")
        report=qr_dns(lookup_for(fqdn(QR_HOST)))
        self.assertEqual(report["state"],"gateway_cname")
        self.assertTrue(report["challengeTxtPresent"])
        self.assertNotIn("private-test-value",json.dumps(report))
        self.assertEqual(qr_dns(lookup_for(a="192.0.2.1"))["state"],"occupied")
        self.assertFalse(qr_dns(lookup_for(fqdn(QR_HOST),conflict=True))["agreement"])

    def test_qr_certificates_accept_only_exact_and_matching_wildcard(self):
        now=dt.datetime(2026,12,29,tzinfo=dt.timezone.utc)
        c={"id":"a"*20,"folderId":FOLDER,"status":"ISSUED","notAfter":"2027-02-01T00:00:00Z"}
        report=qr_certificates([{**c,"domains":[QR_NAME]},{**c,"id":"b"*20,"domains":["*."+QR_ROOT]},
            {**c,"id":"c"*20,"domains":[QR_ROOT]},{**c,"id":"d"*20,"domains":["*.qr."+QR_ROOT]}],now)
        self.assertEqual(report["count"],2)
        self.assertTrue(report["usable"])
        self.assertFalse(qr_certificates([{**c,"domains":[QR_NAME],"status":"VALIDATING"}],now)["usable"])
        self.assertFalse(qr_certificates([{**c,"domains":[QR_NAME],"notAfter":"2026-12-30T00:00:00Z"}],now)["usable"])

    def test_qr_gateway_exact_identity_and_domain_attachment(self):
        g={"id":QR_ID,"folderId":FOLDER,"domain":QR_HOST,"status":"ACTIVE","attachedDomains":[]}
        self.assertFalse(qr_gateway(lambda _:g)["customDomainAttached"])
        attached={**g,"attachedDomains":[{"domain":QR_NAME,"enabled":True,"certificateId":"a"*20}]}
        self.assertTrue(qr_gateway(lambda _:attached)["customDomainEnabled"])
        with self.assertRaises(ValueError):qr_gateway(lambda _:{**g,"domain":"wrong.example.net"})
        with self.assertRaises(ValueError):qr_gateway(lambda _:{**g,"id":"b"*20})

    def test_qr_zone_exists_but_delegation_is_not_assumed(self):
        z={"folderId":FOLDER,"id":"z"*20,"zone":fqdn(QR_ROOT),"publicVisibility":{}}
        self.assertFalse(qr_zone([z],{"nameservers":["ns1.example.net."]})["authoritativeInCloud"])
        self.assertTrue(qr_zone([z],{"nameservers":["ns1.yandexcloud.net.","ns2.yandexcloud.net."]})["authoritativeInCloud"])
        self.assertFalse(qr_zone([],{"nameservers":[]})["authoritativeInCloud"])
