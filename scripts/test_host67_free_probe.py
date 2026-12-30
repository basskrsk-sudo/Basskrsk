import importlib.util
import io
import json
from pathlib import Path
import unittest
import zipfile

spec = importlib.util.spec_from_file_location("probe", Path(__file__).with_name("host67-free-probe.py"))
p = importlib.util.module_from_spec(spec)
spec.loader.exec_module(p)

class TestGuard(unittest.TestCase):
    def site(self, **kw):
        return dict(id=747, url=p.URL, region="ru", blocked=False, published=False, spa=True, disk_bytes=0, **kw)
    def test_exact_site(self):
        self.assertEqual(p.exact_site(self.site())["id"],747)
        for k,v in [("id",748),("id",True),("url","https://hvostmarket-edge.host67.net.evil.example"),("region","eu"),("blocked",True),("disk_bytes",-1)]:
            s=self.site()
            s[k]=v
            with self.assertRaises(p.Guard):
                p.exact_site(s)
    def test_domains(self):
        self.assertIsNone(p.domains_state(self.site()))
        self.assertTrue(p.domains_state(self.site(domains=[{"hostname":p.HOST}])))
        self.assertFalse(p.domains_state(self.site(domains=[{"hostname":"xn--80adktilqfjfx.xn--p1ai"}])))
    def test_arguments(self):
        schema={"type":"object","properties":{"site_id":{"type":"integer"},"zip_base64":{"type":"string"}},"required":["site_id"]}
        self.assertEqual(p.tool_args(schema,"get_site"),{"site_id":747})
        self.assertEqual(p.tool_args(schema,"publish_site",b"abc"),{"site_id":747,"zip_base64":"YWJj"})
        schema["required"].append("other")
        with self.assertRaises(p.Guard):
            p.tool_args(schema,"publish_site",b"abc")
    def test_rpc(self):
        msg={"jsonrpc":"2.0","id":4,"result":{"ok":True}}
        raw=json.dumps(msg).encode()
        self.assertEqual(p.parse_rpc(raw,"application/json",4),{"ok":True})
        self.assertEqual(p.parse_rpc(b"event: message\r\ndata: "+raw+b"\r\n\r\n","text/event-stream",4),{"ok":True})
        with self.assertRaises(p.Guard):
            p.parse_rpc(raw,"application/json",5)
    def test_publish_guard(self):
        confirmation = "PUBLISH_EMPTY_747_FREE_SITE"
        p.publish_guard(self.site(), True, confirmation, False)
        p.publish_guard(self.site(), None, confirmation, True)
        for domains, phrase, confirmed in [(False, confirmation, True), (None, confirmation, False), (True, "", True)]:
            with self.assertRaises(p.Guard):
                p.publish_guard(self.site(), domains, phrase, confirmed)
        for changed in [{"published": True}, {"disk_bytes": 65}, {"id": 748}]:
            s = self.site()
            s.update(changed)
            with self.assertRaises(p.Guard):
                p.publish_guard(s, True, confirmation, True)
    def test_archive(self):
        with zipfile.ZipFile(io.BytesIO(p.make_archive())) as z:
            self.assertEqual(set(z.namelist()),set(p.FILES))
            self.assertIn(p.MARKER,z.read("index.html"))
            self.assertIn(b"connect-src 'none'",z.read("index.html"))
            self.assertNotIn(b"https://app.host67.com",z.read("probe.js"))
        self.assertEqual(p.make_archive(),p.make_archive())

if __name__ == "__main__":
    unittest.main()
