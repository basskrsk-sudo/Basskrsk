import unittest
from reserve_checkout_capacity import capacity_report
from reserve_scanner_release import CONTACT_TAG,DIRECT_TAG,SCANNER_TAG
from reserve_rollout_preflight import ROLLBACK

class CapacityTests(unittest.TestCase):
    def fixture(self):
        fid="f"*20
        rows=[{"id":"a"*20,"functionId":fid,"tags":[CONTACT_TAG,"$latest"]},
              {"id":"b"*20,"functionId":fid,"tags":[ROLLBACK]},
              {"id":"c"*20,"functionId":fid,"tags":[SCANNER_TAG,"unknown-label"]}]
        return fid,rows
    def test_inventory_is_observation_not_retirement_permission(self):
        fid,rows=self.fixture()
        r=capacity_report(rows,fid,CONTACT_TAG,CONTACT_TAG,[{"functionId":fid,"tag":SCANNER_TAG}])
        self.assertEqual(r["customTagCount"],4)
        self.assertEqual(r["tagCountIncludingLatest"],5)
        self.assertEqual(r["unknownTagCount"],1)
        self.assertNotIn("unknown-label",str(r))
        self.assertFalse(r["directTagExists"])
        self.assertFalse(r["retirementAuthorized"])
        self.assertFalse(r["quotaReasonVerified"])
        self.assertTrue(r["rollbackPresent"])
        self.assertEqual(r["cloudWrites"],0)
        tags={x["tag"]:x for x in r["knownTags"]}
        self.assertTrue(tags[CONTACT_TAG]["protectedVersion"])
        self.assertTrue(tags[ROLLBACK]["protectedVersion"])
        self.assertTrue(tags[SCANNER_TAG]["hasScalingPolicy"])
        self.assertEqual(tags[SCANNER_TAG]["tagCountOnVersion"],2)
    def test_unknown_policies_and_ambiguous_tags_fail_closed(self):
        fid,rows=self.fixture()
        with self.assertRaises(SystemExit):
            capacity_report(rows,fid,CONTACT_TAG,CONTACT_TAG,[{"functionId":fid,"tag":"absent"}])
        rows[1]["tags"].append(CONTACT_TAG)
        with self.assertRaises(SystemExit):
            capacity_report(rows,fid,CONTACT_TAG,CONTACT_TAG,[])
    def test_candidate_existing_and_worker_preserved(self):
        fid,rows=self.fixture()
        rows.append({"id":"d"*20,"functionId":fid,"tags":[DIRECT_TAG]})
        r=capacity_report(rows,fid,CONTACT_TAG,CONTACT_TAG,[])
        self.assertTrue(r["directTagExists"])
        self.assertFalse(r["retirementAuthorized"])
