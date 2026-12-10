import copy
import unittest
from urllib.parse import parse_qs, urlsplit
from reserve_session_version import ACCOUNT, pin_version, release_version

FID = "a" * 20
VID = "b" * 20
TAG = "session-" + VID


class Mock:
    def __init__(self):
        self.v = {"id": VID, "functionId": FID, "status": "ACTIVE",
                  "description": "Synthetic MAX club session test",
                  "serviceAccountId": ACCOUNT, "entrypoint": "index.handler",
                  "environment": {"RESERVE_CLUB_SESSION_ONLY":"1","EMERGENCY_ENABLED":"0",
                    "EMERGENCY_EXPECT_TEST":"1","RESERVE_CLUB_SESSION":"c"*32,
                    "RESERVE_CLUB_EXPIRES":"1800000000000"},
                  "tags":["club-session","$latest"]}
        self.other = None
        self.calls = []
        self.incomplete = False
        self.bad_readback = False

    def yc(self,path,data=None,label=""):
        self.calls.append((path,data))
        if path.startswith("/versions:byTag?"):
            tag = parse_qs(urlsplit(path).query)["tag"][0]
            assert tag in self.v["tags"]
            result = copy.deepcopy(self.v)
            if tag == TAG and self.bad_readback:
                result["id"] = "d"*20
            return result
        if path.startswith("/versions?"):
            return {"versions":[copy.deepcopy(self.v)]+([self.other] if self.other else []),
                    "nextPageToken":"next" if self.incomplete else ""}
        if path == "/versions/"+VID+":setTag":
            assert data == {"tag": TAG}
            self.v["tags"].append(TAG)
            return {}
        if path == "/versions/"+VID+":removeTag":
            assert data == {"tag":TAG}
            self.v["tags"].remove(TAG)
            return {}
        raise AssertionError(path)


class Tests(unittest.TestCase):
    def test_exact_pin_reuse_release(self):
        m=Mock(); original=copy.deepcopy(m.v)
        self.assertEqual(pin_version(m.yc,lambda o:o,FID,original),TAG)
        self.assertEqual(pin_version(m.yc,lambda o:o,FID,original),TAG)
        self.assertEqual(sum(":setTag" in p for p,d in m.calls),1)
        release_version(m.yc,lambda o:o,FID,original)
        self.assertEqual(m.v["tags"],["club-session","$latest"])
        release_version(m.yc,lambda o:o,FID,original)
        self.assertEqual(sum(":removeTag" in p for p,d in m.calls),1)

    def test_collision_and_incomplete_list_fail_before_write(self):
        for kind in ("collision","incomplete"):
            m=Mock()
            if kind=="collision":m.other={"id":"d"*20,"tags":[TAG]}
            else:m.incomplete=True
            with self.assertRaises(SystemExit):
                pin_version(m.yc,lambda o:o,FID,copy.deepcopy(m.v))
            self.assertTrue(all(d is None for p,d in m.calls))

    def test_wrong_version_and_live_function_fail_closed(self):
        for key,value in (("id","d"*20),("serviceAccountId","other"),("entrypoint","other")):
            m=Mock(); v=copy.deepcopy(m.v);v[key]=value
            with self.assertRaises(SystemExit):
                pin_version(m.yc,lambda o:o,FID,v)
            self.assertTrue(all(d is None for p,d in m.calls))
        m=Mock(); m.bad_readback=True
        with self.assertRaises(SystemExit):
            pin_version(m.yc,lambda o:o,FID,copy.deepcopy(m.v))
        self.assertFalse(any(":removeTag" in p for p,d in m.calls))


if __name__=="__main__":
    unittest.main()
