import importlib.util
from pathlib import Path
import unittest
from unittest.mock import patch
spec=importlib.util.spec_from_file_location("dns",Path(__file__).with_name("host67-dns-readiness.py"))
m=importlib.util.module_from_spec(spec)
spec.loader.exec_module(m)

class Client:
    def __init__(self,pages):
        self.pages=iter(pages)
        self.calls=[]
    def initialize(self):
        pass
    def call(self,name,args):
        self.calls.append((name,args))
        if name=="list_dns_zones":
            return {"zones":[{"zone":m.DOMAIN}]}
        assert name=="get_dns_zone"
        return next(self.pages)

def rows():
    return [{"id":"r1","name":"@","type":"A","ttl":300,"value":m.KNOWN_MAIN},
            {"id":"r2","name":"pay","type":"CNAME","ttl":300,"value":m.PROTECTED["pay"]},
            {"id":"r3","name":"qr","type":"CNAME","ttl":300,"value":m.PROTECTED["qr"]},
            {"id":"r4","name":"@","type":"TXT","ttl":300,"value":"PRIVATE_FIXTURE_NOT_LOGGED"}]

def page(records,offset=None,**change):
    return dict({"zone":m.DOMAIN,"state":"active","revision":5,"publication_revision":5,
                 "records":records,"routes":[],"next_offset":offset},**change)

class PreviewClient(Client):
    def __init__(self,pages):
        super().__init__(pages)
        self.previews=[]
    def rehearsal(self,records,revision):
        self.previews.append(m.rehearsal_args(records,revision))
        return {"preview_id":"PRIVATE_PREVIEW_FIXTURE","before":records,
                "after":[{"value":"PRIVATE_FIXTURE_NOT_LOGGED"}]}

class Tests(unittest.TestCase):
    def test_experiment_marker_preserves_all_original_records(self):
        token="h67_mcp_test_fixture_not_real"
        a=m.experiment_snapshot(rows(),5,token)
        b=m.experiment_snapshot(rows()+[
            {"id":"r5","name":"edge-test","type":"A","ttl":300,"value":"192.0.2.1"},
            {"id":"r6","name":"_acme-challenge.edge-test","type":"TXT","ttl":300,
             "value":"PRIVATE_FIXTURE_NOT_LOGGED"}],6,token)
        self.assertEqual(a["non_test_records_marker_v1"],b["non_test_records_marker_v1"])
        self.assertEqual(b["test_subtree_record_count"],2)
        self.assertTrue(b["test_subtree_has_only_expected_owners"])
        self.assertFalse(b["test_name_preflight_ok"])
        self.assertFalse(b["zone_backup_verified"])
        self.assertNotIn("PRIVATE_FIXTURE_NOT_LOGGED",str(b))
        self.assertNotIn(token,str(b))
        data=rows()
        data[-1]["value"]="another private fixture"
        self.assertNotEqual(a["non_test_records_marker_v1"],
                            m.experiment_snapshot(data,5,token)["non_test_records_marker_v1"])
        self.assertNotEqual(a["non_test_records_marker_v1"],
                            m.experiment_snapshot(rows(),5,"different_token")["non_test_records_marker_v1"])

    def test_experiment_baseline_requires_exact_seven_and_no_wildcard(self):
        data=rows()+[
            {"id":"r5","name":"one","type":"TXT","ttl":300,"value":"fixture"},
            {"id":"r6","name":"two","type":"TXT","ttl":300,"value":"fixture"},
            {"id":"r7","name":"three","type":"TXT","ttl":300,"value":"fixture"}]
        token="h67_mcp_test_fixture_not_real"
        self.assertTrue(m.experiment_snapshot(data,5,token)["test_name_preflight_ok"])
        data[-1]["name"]="*"
        self.assertFalse(m.experiment_snapshot(data,5,token)["test_name_preflight_ok"])
        data[-1]["name"]="unexpected.edge-test"
        result=m.experiment_snapshot(data,5,token)
        self.assertFalse(result["test_name_preflight_ok"])
        self.assertFalse(result["test_subtree_has_only_expected_owners"])

    def test_preview_contract_fixed_args_and_no_state_change(self):
        c=PreviewClient([page(rows()),page(rows())])
        with patch.object(m,"log") as log:
            result=m.inspect(c,preview_contract=True)
            self.assertTrue(result["post_preview_zone_unchanged"])
            self.assertFalse(result["production_failover_diff_verified"])
            self.assertFalse(result["activation_allowed"])
            self.assertEqual(result["dns_writes"],0)
            self.assertEqual(result["preview_calls"],1)
            self.assertEqual(c.previews,[{"zone":m.DOMAIN,"revision":5,"remove_ids":["r1"],
                "add":[{"name":"@","type":"A","ttl":600,"value":m.KNOWN_MAIN}]}])
            self.assertNotIn("PRIVATE_PREVIEW_FIXTURE",str(log.call_args_list))
            self.assertNotIn("PRIVATE_FIXTURE_NOT_LOGGED",str(log.call_args_list))
        self.assertEqual([x[0] for x in c.calls],["list_dns_zones","get_dns_zone",
                                                "list_dns_zones","get_dns_zone"])

    def test_preview_rejects_changed_baseline_and_reread(self):
        bad=rows()
        bad[0]["value"]="192.0.2.1"
        c=PreviewClient([page(bad)])
        with self.assertRaises(m.p.Guard):
            m.inspect(c,preview_contract=True)
        self.assertEqual(c.previews,[])
        c=PreviewClient([page(rows()),page(rows(),revision=6,publication_revision=6)])
        with self.assertRaises(m.p.Guard):
            m.inspect(c,preview_contract=True)
        changed=rows()
        changed[-1]["value"]="different"
        with self.assertRaises(m.p.Guard):
            m.inspect(PreviewClient([page(rows()),page(changed)]),preview_contract=True)

    def test_preview_rpc_has_no_general_write_capability(self):
        c=m.DNSPreviewMCP("h67_mcp_fixture_12345")
        c.schemas={"preview_dns_changes":{"properties":{
            "zone":{"type":"string"},"revision":{"type":"integer"},
            "remove_ids":{"type":"array"},"add":{"type":"array"}}}}
        with patch.object(c,"_invoke",return_value={"preview_id":"fixture"}) as invoke:
            c.rehearsal(rows(),5)
            invoke.assert_called_once_with("preview_dns_changes",m.rehearsal_args(rows(),5))
            for name in ("apply_dns_changes","preview_dns_changes","add_domain"):
                with self.assertRaises(m.p.Guard):
                    c.call(name,{})
    def test_exact_scope_required(self):
        with self.assertRaises(m.p.Guard):
            m.DNSMCP("h67_full_token_fixture_123")
        c=m.DNSMCP("h67_mcp_fixture_12345")
        c.schemas={}
        for name in ("apply_dns_changes","publish_site","add_domain","preview_dns_changes"):
            with self.assertRaises(m.p.Guard):
                c.call(name,{})
    def test_complete_read_only_and_no_private_values(self):
        c=Client([page(rows()[:2],2),page(rows()[2:])])
        with patch.object(m,"log") as log:
            r=m.inspect(c)
            self.assertTrue(r["api_zone_matches_public_baseline"])
            self.assertEqual(r["record_count"],4)
            self.assertEqual(r["dns_writes"],0)
            self.assertFalse(r["activation_allowed"])
            self.assertNotIn("PRIVATE_FIXTURE_NOT_LOGGED",str(log.call_args_list))
        self.assertEqual([x[0] for x in c.calls],["list_dns_zones","get_dns_zone","get_dns_zone"])
    def test_reject_stale_wrong_zone_routing_and_missing_record_id(self):
        for change in ({"publication_revision":4},{"zone":"example.org"},{"routes":[{}]},{"state":"syncing"}):
            with self.assertRaises(m.p.Guard):
                m.inspect(Client([page(rows(),**change)]))
        bad=rows()
        bad[0].pop("id")
        with self.assertRaises(m.p.Guard):
            m.inspect(Client([page(bad)]))
    def test_reject_duplicate_and_pagination_race(self):
        for pages in ([page(rows()[:2],2),page(rows()[2:],revision=6,publication_revision=6)],
                      [page(rows()[:2],1)],
                      [page(rows()+rows()[:1])]):
            with self.assertRaises(m.p.Guard):
                m.inspect(Client(pages))
    def test_relative_nested_owners_and_absolute_names(self):
        for raw,expected in (("@",m.DOMAIN),("qr","qr."+m.DOMAIN),
                             ("_acme-challenge.qr","_acme-challenge.qr."+m.DOMAIN),
                             ("selector._domainkey","selector._domainkey."+m.DOMAIN),
                             ("*.shop","*.shop."+m.DOMAIN),
                             ("QR."+m.DOMAIN+".","qr."+m.DOMAIN),
                             (m.DOMAIN+".",m.DOMAIN)):
            self.assertEqual(m.owner(raw),expected)
        data=rows()+[
            {"id":"r5","name":"_acme-challenge.qr","type":"TXT","ttl":300,"value":"PRIVATE_FIXTURE_NOT_LOGGED"},
            {"id":"r6","name":"selector._domainkey","type":"TXT","ttl":300,"value":"PRIVATE_FIXTURE_NOT_LOGGED"},
            {"id":"r7","name":"*.shop","type":"A","ttl":300,"value":"192.0.2.1"}]
        with patch.object(m,"log") as log:
            result=m.inspect(Client([page(data)]))
            self.assertTrue(result["api_zone_matches_public_baseline"])
            self.assertEqual(result["record_count"],7)
            self.assertNotIn("PRIVATE_FIXTURE_NOT_LOGGED",str(log.call_args_list))
            self.assertNotIn("_acme-challenge.qr",str(log.call_args_list))
    def test_no_ambiguous_protected_owner_or_foreign_absolute(self):
        for name in (None,"",".","qr..","qr.."+m.DOMAIN+".","evil.example.","/qr","qr\\\\pay",
                     " qr","qr@","a.*","a/b","a\n"):
            with self.assertRaises(m.p.Guard):
                m.owner(name)
        # A dotted relative name is not an alias for an absolute owner.
        self.assertEqual(m.owner("qr."+m.DOMAIN),"qr."+m.DOMAIN+"."+m.DOMAIN)
        data=rows()
        data[1]["name"]="pay."+m.DOMAIN
        self.assertFalse(m.inspect(Client([page(data)]))["api_zone_matches_public_baseline"])
        data=rows()
        data.append({"id":"r8","name":"qr."+m.DOMAIN+".","type":"AAAA","ttl":300,"value":"2001:db8::1"})
        self.assertFalse(m.inspect(Client([page(data)]))["api_zone_matches_public_baseline"])
    def test_extra_address_or_bad_ttl_not_ready(self):
        for mode in ("ttl","extra","cname"):
            records=rows()
            if mode=="ttl":
                records[0]["ttl"]=3600
            elif mode=="extra":
                records.append({"id":"r5","name":"@","type":"AAAA","ttl":300,"value":"2001:db8::1"})
            else:
                records[1]["value"]="elsewhere.example."
            self.assertFalse(m.inspect(Client([page(records)]))["api_zone_matches_public_baseline"])

if __name__=="__main__":
    unittest.main()
