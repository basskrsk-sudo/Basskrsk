import importlib.util
import pathlib
import unittest

spec=importlib.util.spec_from_file_location("trial",pathlib.Path(__file__).with_name("reserve-max-subscription-trial.py"))
m=importlib.util.module_from_spec(spec)
spec.loader.exec_module(m)

class Mock:
    def __init__(self, mode="parallel"):
        self.mode=mode
        self.original={m.PRIMARY:["message_created","bot_started","message_callback"]}
        self.state=dict(self.original)
        self.calls=[]
        self.preview=0
        self.t=0
    def api(self,method,body=None):
        self.calls.append((method,body))
        if method=="GET":
            return {"subscriptions":[{"url":u,"update_types":t} for u,t in self.state.items()]}
        if method=="POST":
            if body["url"]==m.RESERVE:
                if self.mode=="replace":
                    self.state.clear()
                self.state[m.RESERVE]=body["update_types"]
                if self.mode=="timeout":
                    raise m.TrialError("max_request_unconfirmed")
            else:
                self.state[body["url"]]=body.get("update_types")
            return {"success":True}
        if method=="DELETE":
            assert body=={"url":m.RESERVE}
            del self.state[m.RESERVE]
            return {"success":True}
        raise AssertionError(method)
    def start(self):
        self.preview+=1
        return {"preview":True}
    def run(self,secret="main-secret",verify=lambda s,u:True,status=lambda:{"state":"approved","version":1}):
        return m.run_trial(self.api,secret,"reserve-secret",self.start,status,verify_primary=verify,
            clock=lambda:self.t,sleep=lambda n:setattr(self,"t",self.t+n),report=lambda s:None,duration=15)

class TrialTests(unittest.TestCase):
    def assert_restored(self,f):
        self.assertEqual(m.snapshot(f.api("GET")),m.snapshot({"subscriptions":[{"url":u,"update_types":t} for u,t in f.original.items()]}))
        self.assertTrue(all(b=={"url":m.RESERVE} for method,b in f.calls if method=="DELETE"))
    def test_native_decision_and_rollback(self):
        f=Mock()
        self.assertEqual(f.run(),"approved")
        self.assertEqual(f.preview,1)
        self.assert_restored(f)
    def test_missing_secret_prevents_mutation(self):
        f=Mock()
        with self.assertRaisesRegex(m.TrialError,"rollback_secret_missing"):f.run(secret="")
        self.assertEqual(f.calls,[])
    def test_invalid_primary_secret_prevents_mutation(self):
        f=Mock()
        with self.assertRaisesRegex(m.TrialError,"primary_rollback_secret_not_verified"):f.run(verify=lambda s,u:False)
        self.assertTrue(all(method=="GET" for method,b in f.calls))
    def test_replacement_is_restored_before_preview(self):
        f=Mock("replace")
        with self.assertRaisesRegex(m.TrialError,"parallel_subscription_not_verified"):f.run()
        self.assertEqual(f.preview,0)
        self.assert_restored(f)
        self.assertTrue(any(method=="POST" and b["url"]==m.PRIMARY for method,b in f.calls))
    def test_ambiguous_post_is_cleaned(self):
        f=Mock("timeout")
        with self.assertRaisesRegex(m.TrialError,"max_request_unconfirmed"):f.run()
        self.assertEqual(f.preview,0)
        self.assert_restored(f)
    def test_timeout_removes_test_subscription(self):
        f=Mock()
        with self.assertRaisesRegex(m.TrialError,"no_native_callback_observed"):f.run(status=lambda:{"state":"pending","version":0})
        self.assert_restored(f)
    def test_other_subscriptions_are_never_modified(self):
        f=Mock()
        f.state["https://example.test/other"]=None
        with self.assertRaisesRegex(m.TrialError,"expected_single_known_primary"):f.run()
        self.assertTrue(all(method=="GET" for method,b in f.calls))
    def test_manual_detach_is_scoped(self):
        f=Mock()
        f.state[m.RESERVE]=["message_callback"]
        self.assertTrue(m.detach(f.api,"main-secret",verify_primary=lambda s,u:True))
        self.assert_restored(f)

    def test_exact_legacy_primary_is_preserved_including_unicode_spelling(self):
        for url in sorted(m.PRIMARY_URLS):
            with self.subTest(url=url):
                f=Mock("replace")
                f.original={url:["message_created","bot_started","message_callback"]}
                f.state=dict(f.original)
                checked=[]
                with self.assertRaisesRegex(m.TrialError,"parallel_subscription_not_verified"):
                    f.run(verify=lambda s,u: checked.append(u) or u==url)
                self.assert_restored(f)
                self.assertTrue(checked and all(u==url for u in checked))
                self.assertTrue(any(method=="POST" and b["url"]==url for method,b in f.calls))
    def test_unknown_primary_and_ambiguous_origins_fail_before_mutation(self):
        for urls in [{"https://other.example/api/max/webhook"}, {"https://тайга-корм.рф:443/api/max/webhook"}, {m.PRIMARY, "https://тайга-корм.рф/api/max/webhook"}]:
            f=Mock()
            f.state={url:None for url in urls}
            with self.assertRaisesRegex(m.TrialError,"expected_single_known_primary"):
                f.run()
            self.assertTrue(all(method=="GET" for method,b in f.calls))
    def test_noop_never_contacts_unknown_host(self):
        class NoNetwork:
            def open(self,*args,**kwargs):
                raise AssertionError("must not connect")
        self.assertFalse(m.primary_responds("main-secret","https://other.example/api/max/webhook",opener=NoNetwork()))

if __name__=="__main__":
    unittest.main()
