import unittest
from urllib.parse import urlparse, parse_qs
from reserve_pin_rollback import pin_rollback, FOLDER, FUNCTION, VERSION, TAG


class PinRollbackTests(unittest.TestCase):
    def setUp(self):
        self.fid = "f" * 20
        self.function = {"id": self.fid, "name": FUNCTION, "folderId": FOLDER}
        self.latest = VERSION
        self.versions = {VERSION: ["$latest"], "a" * 20: []}
        self.posts = []

    def yc(self, path, data=None, label=""):
        url = urlparse(path)
        q = parse_qs(url.query)
        if url.path == "/versions:byTag":
            tag = q["tag"][0]
            self.assertEqual(q["functionId"], [self.fid])
            vid = self.latest if tag == "$latest" else next(k for k, tags in self.versions.items() if tag in tags)
            return {"id": vid, "functionId": self.fid, "status": "ACTIVE", "tags": self.versions[vid], "environment": {"private": "do-not-log"}}
        if url.path == "/versions":
            return {"versions": [{"id": vid, "tags": tags} for vid, tags in self.versions.items()]}
        self.assertEqual(url.path, "/versions/" + VERSION + ":setTag")
        self.assertEqual(data, {"tag": TAG})
        self.posts.append(data)
        self.versions[VERSION].append(TAG)
        return {"done": True}

    def run_pin(self, folder=FOLDER, matches=None):
        pin_rollback(self.yc, lambda op: op, [self.function] if matches is None else matches, folder)

    def test_pins_once_and_is_idempotent(self):
        self.run_pin()
        self.run_pin()
        self.assertEqual(self.posts, [{"tag": TAG}])
        self.assertEqual(self.latest, VERSION)

    def test_stale_latest_refused(self):
        self.latest = "a" * 20
        self.versions[self.latest] = ["$latest"]
        with self.assertRaises(SystemExit):
            self.run_pin()
        self.assertEqual(self.posts, [])

    def test_collision_refused(self):
        self.versions["a" * 20] = [TAG]
        with self.assertRaises(SystemExit):
            self.run_pin()
        self.assertEqual(self.posts, [])

    def test_wrong_resource_refused(self):
        for folder, matches in [("bad", [self.function]), (FOLDER, []), (FOLDER, [{**self.function, "name": "other"}])]:
            with self.assertRaises(SystemExit):
                self.run_pin(folder, matches)
        self.assertEqual(self.posts, [])


if __name__ == "__main__":
    unittest.main()
