import unittest
from pathlib import Path
from unittest.mock import patch
from tempfile import TemporaryDirectory
import reserve_release_plan as p
from reserve_auto_stage import LIVE_TAG

class ReleasePlanTests(unittest.TestCase):
    def test_existing_occupied_rollback_is_not_free_capacity(self):
        rows=[{"id":"live","tags":[LIVE_TAG,"$latest"]},
              {"id":"old","tags":["rollback"]+[f"pin{i}" for i in range(7)]}]
        self.assertFalse(p.capacity(rows,"live")["canPreserveWithoutReplacing"])
        rows[1]["tags"].pop()
        self.assertTrue(p.capacity(rows,"live")["freeTagSlot"])
        rows[0]["tags"].append("saved-live")
        self.assertTrue(p.capacity(rows,"live")["servingAlreadyPinned"])
        self.assertTrue(p.capacity(rows,"live")["canPreserveWithoutReplacing"])
        rows[1]["tags"].append("saved-live")
        with self.assertRaises(ValueError):p.capacity(rows,"live")

    def test_noop_and_changed_source_classification(self):
        with TemporaryDirectory() as tmp:
            root=Path(tmp)
            for name in p.RUNTIME:
                f=root/name;f.parent.mkdir(parents=True,exist_ok=True);f.write_bytes(b"fixture")
            cap={"canPreserveWithoutReplacing":False,"servingIsLatest":True}
            with patch.object(p,"RUNTIME",{name:p.git_blob(b"fixture") for name in p.RUNTIME}):
                def state(c=cap,source=p.SERVING_SOURCE):
                    return p.classify(root,p.SERVING_VERSION,source,c)
                self.assertEqual(state()["state"],"no_runtime_change")
                self.assertEqual(state(source="a"*40)["state"],"baseline_unverified")
                (root/p.OBSERVER).write_bytes(b"new")
                self.assertEqual(state()["state"],"rollback_capacity_blocked")
                self.assertEqual(state({**cap,"canPreserveWithoutReplacing":True})["state"],"observer_change_review_required")
                self.assertEqual(state({"canPreserveWithoutReplacing":True,"servingIsLatest":False})["state"],"latest_version_review_required")
                (root/"scripts/reserve-flow.cjs").write_bytes(b"new")
                result=state()
                self.assertEqual(result["state"],"manual_review_runtime_change")
                self.assertFalse(result["publicationPerformed"])
                self.assertFalse(result["automaticPublicationEnabled"])
                (root/"scripts/reserve-flow.cjs").unlink()
                self.assertEqual(state()["state"],"source_unavailable")

    def test_accepted_manifest_has_exact_runtime_set(self):
        self.assertEqual(len(p.RUNTIME),13)
        for name,blob in p.RUNTIME.items():
            self.assertRegex(name,r"^scripts/[a-z-]+\\.cjs$")
            self.assertRegex(blob,r"^[a-f0-9]{40}$")
