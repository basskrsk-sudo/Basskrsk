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
    def test_update_guard(self):
        for old, phrase in [("probe","UPDATE_TEST_ROUTER_747"),("router","RESTORE_TEST_PROBE_747")]:
            size = sum(map(len,p.profile_files(old).values()))
            site = self.site()
            site.update(published=True,disk_bytes=size+16)
            p.update_guard(site,True,phrase,False,old)
            p.update_guard(site,None,phrase,True,old)
            for changed in [{"disk_bytes":size+65},{"disk_bytes":size-1},{"spa":False},{"published":False},{"id":748}]:
                other = dict(site,**changed)
                with self.assertRaises(p.Guard):
                    p.update_guard(other,True,phrase,True,old)
            for d, c, operator in [(False,phrase,True),(None,phrase,False),(True,"",True)]:
                with self.assertRaises(p.Guard):
                    p.update_guard(site,d,c,operator,old)
    def test_version_detection_and_exact_probe(self):
        from unittest.mock import patch
        for profile in p.PROFILES:
            files=p.profile_files(profile)
            def read(uri):
                name=uri.lstrip("/")
                if name not in files:
                    name="index.html"
                return 200,False,files[name],True
            with patch.object(p,"read_public",side_effect=read):
                self.assertEqual(p.detect_profile(),profile)
                self.assertTrue(all(p.public_probe(profile,strict_html=True).values()))
            with patch.object(p,"read_public",return_value=(200,False,files["index.html"]+b"x",True)):
                with self.assertRaises(p.Guard):
                    p.detect_profile()
                self.assertFalse(all(p.public_probe(profile,strict_html=True).values()))
    def test_html_identity(self):
        expected = b"<html>\n<body>x</body>\n</html>\n"
        self.assertTrue(p.html_identity(expected,expected))
        self.assertTrue(p.html_identity(expected[:-1],expected))
        self.assertTrue(p.html_identity(expected.replace(b"\n",b"\r\n"),expected))
        for changed in [expected+b"x",expected+b"\n",expected.replace(b"x",b"y"),expected.replace(b"<body>",b"<body><script>1</script>"),expected.replace(b"\n",b" "),b"\xef\xbb\xbf"+expected]:
            self.assertFalse(p.html_identity(changed,expected))
    def test_router_archive(self):
        with zipfile.ZipFile(io.BytesIO(p.make_archive("router"))) as z:
            self.assertEqual(set(z.namelist()),{"index.html","router.js","router.css"})
            self.assertIn(b"hm-host67-router-v2",z.read("index.html"))
            self.assertIn(b"LIVE_GATEWAY_ENABLED=false",z.read("router.js"))
            self.assertIn(b"connect-src 'none'",z.read("index.html"))
            self.assertNotIn(b"fetch(",z.read("router.js"))
        self.assertEqual(p.make_archive("router"),p.make_archive("router"))
    def test_archive(self):
        with zipfile.ZipFile(io.BytesIO(p.make_archive())) as z:
            self.assertEqual(set(z.namelist()),set(p.FILES))
            self.assertIn(p.MARKER,z.read("index.html"))
            self.assertIn(b"connect-src 'none'",z.read("index.html"))
            self.assertNotIn(b"https://app.host67.com",z.read("probe.js"))
        self.assertEqual(p.make_archive(),p.make_archive())

if __name__ == "__main__":
    unittest.main()
