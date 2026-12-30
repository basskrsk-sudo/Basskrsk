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
        for old, new, phrase in p.UPDATE_ACTIONS.values():
            size = sum(map(len,p.profile_files(old).values()))
            site = self.site()
            site.update(published=True,disk_bytes=size+16)
            p.update_guard(site,True,phrase,False,old,new)
            p.update_guard(site,None,phrase,True,old,new)
            for changed in [{"disk_bytes":size+65},{"disk_bytes":size-1},{"spa":False},{"published":False},{"id":748}]:
                other = dict(site,**changed)
                with self.assertRaises(p.Guard):
                    p.update_guard(other,True,phrase,True,old,new)
            for d, c, operator in [(False,phrase,True),(None,phrase,False),(True,"",True)]:
                with self.assertRaises(p.Guard):
                    p.update_guard(site,d,c,operator,old,new)
    def test_incident_archive_and_direction_guards(self):
        from unittest.mock import patch
        with zipfile.ZipFile(io.BytesIO(p.make_archive("incident"))) as z:
            self.assertEqual(set(z.namelist()), {"index.html", "incident.css", "incident.js"})
            self.assertIn(b"const ROOT_INCIDENT_ARMED=false;", z.read("incident.js"))
        for old, new, phrase in p.UPDATE_ACTIONS.values():
            site = self.site()
            site.update(published=True, disk_bytes=sum(map(len, p.profile_files(old).values()))+1)
            for wrong_old, wrong_new, wrong_phrase in p.UPDATE_ACTIONS.values():
                if (old,new) != (wrong_old,wrong_new):
                    with self.assertRaises(p.Guard):
                        p.update_guard(site, True, wrong_phrase, True, old, new)
        root,names,marker = p.PROFILES["incident"]
        files=p.profile_files("incident")
        original=Path.read_bytes
        def armed(path):
            raw=original(path)
            return raw.replace(b"const ROOT_INCIDENT_ARMED=false;",b"const ROOT_INCIDENT_ARMED=true;") if path==root/"incident.js" else raw
        with patch.object(Path,"read_bytes",armed):
            with self.assertRaises(p.Guard):
                p.make_archive("incident")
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
    def test_known_provider_insertion(self):
        import base64, hashlib
        # Public diagnostic run 52684347085; inert bytes, never executed.
        delta = base64.b64decode("c2NyaXB0PihmdW5jdGlvbigpe3RyeXtuZXcgSW1hZ2UoKS5zcmM9Imh0dHBzOi8vYXBwLjY3aG9zdGluZy5ydS9weD9oPSIrZW5jb2RlVVJJQ29tcG9uZW50KGxvY2F0aW9uLmhvc3RuYW1lKSsiJnA9IitlbmNvZGVVUklDb21wb25lbnQobG9jYXRpb24ucGF0aG5hbWUpKyImcj0iK2VuY29kZVVSSUNvbXBvbmVudChkb2N1bWVudC5yZWZlcnJlcil9Y2F0Y2goZSl7fX0pKCk7PC9zY3JpcHQ+PGEgaHJlZj0iaHR0cHM6Ly82N2hvc3RpbmcucnUiIHRhcmdldD0iX2JsYW5rIiByZWw9Im5vb3BlbmVyIiBzdHlsZT0icG9zaXRpb246Zml4ZWQ7Ym90dG9tOjE2cHg7cmlnaHQ6MTZweDt6LWluZGV4OjIxNDc0ODM2NDc7ZGlzcGxheTpmbGV4O2FsaWduLWl0ZW1zOmNlbnRlcjtnYXA6NnB4O3BhZGRpbmc6N3B4IDEycHg7YmFja2dyb3VuZDojMGYxNzJhO2NvbG9yOiNmZmY7Zm9udDo2MDAgMTNweC8xIHN5c3RlbS11aSwtYXBwbGUtc3lzdGVtLFNlZ29lIFVJLFJvYm90byxzYW5zLXNlcmlmO3RleHQtZGVjb3JhdGlvbjpub25lO2JvcmRlci1yYWRpdXM6OTk5cHg7Ym94LXNoYWRvdzowIDRweCAxNHB4IHJnYmEoMCwwLDAsLjI1KSI+4pqhINCg0LDQsdC+0YLQsNC10YIg0L3QsCZuYnNwOzxzcGFuIHN0eWxlPSJjb2xvcjojODE4Y2Y4Ij42N2hvc3Rpbmc8L3NwYW4+PC9hPjw=")
        self.assertEqual(len(delta), 662)
        self.assertEqual(hashlib.sha256(delta).hexdigest(), p.HOST67_INSERTION_SHA256)
        for profile in p.PROFILES:
            original = p.profile_files(profile)["index.html"]
            offset = original.rfind(b"</body>") + 1
            self.assertGreater(offset, 0)
            served = original[:offset] + delta + original[offset:]
            self.assertEqual(p.html_match_kind(served, original), "known_provider_insertion")
            self.assertTrue(p.html_identity(served, original))
            for bad in [
                original[:offset] + b"X" + delta[1:] + original[offset:],
                original[:offset-1] + delta + original[offset-1:],
                served + b"x",
                served.replace(b"default-src 'none'", b"default-src *"),
                original[:offset] + delta + delta + original[offset:],
            ]:
                self.assertFalse(p.html_identity(bad, original))
            self.assertIn(b"script-src 'self'", original)
            self.assertIn(b"default-src 'none'", original)
            self.assertIn(b"connect-src 'none'", original)
            self.assertIn(b"form-action 'none'", original)
        # Reconstruct the exact published V1 bytes, not just a generic fixture.
        original = p.profile_files("probe")["index.html"]
        offset = original.rfind(b"</body>") + 1
        self.assertEqual(hashlib.sha256(original[:offset]+delta+original[offset:]).hexdigest(),
                         "809f627bac66d46a0ecd06ef82e8f1c20e2f03487bc75d50f3e6294217781238")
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
