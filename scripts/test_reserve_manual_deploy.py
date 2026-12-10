import unittest
from reserve_manual_deploy import extend,NEW,OLD,ANY,EXT,TAG,safe_status

class Tests(unittest.TestCase):
    def test_only_new_paths_added_original_pinned(self):
        fid="a"*20;caller="b"*20
        old={"openapi":"3.0.0","paths":{p:{ANY:{EXT:{"type":"cloud_functions","function_id":fid,"tag":"qr-redirect","service_account_id":caller,"payload_format_version":"1.0"}}} for p in OLD}}
        result=extend(old,fid)
        self.assertEqual(set(result["paths"]),OLD|NEW)
        self.assertEqual({p:result["paths"][p] for p in OLD},old["paths"])
        self.assertEqual(extend(result,fid),result)
        self.assertEqual(set(result["paths"]["/q"]),{"get","head"})
        self.assertEqual(set(result["paths"]["/api/reserve-control/max-webhook"]),{"post"})
        self.assertTrue(all(op[EXT]["tag"]==TAG for p in NEW for op in result["paths"][p].values()))
        old["paths"]["/"][ANY][EXT]["tag"]="$latest"
        with self.assertRaises(SystemExit):extend(old,fid)

    def test_status_rejects_mismatched_target(self):
        s={"mode":"force_reserve","revision":1,"target":"reserve","main":"healthy","mainHealthy":True,"reserveReady":True,"catalog":True,"maintenance":True,"manualOnly":True,"checks":{k:"ok" for k in ("live","health","checkout","reserve")}}
        self.assertEqual(safe_status({"status":s})["mode"],"force_reserve")
        with self.assertRaises(SystemExit):safe_status({"status":{**s,"target":"main"}})
