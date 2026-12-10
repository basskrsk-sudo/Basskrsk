import copy
import unittest
from reserve_catalog_setup import *

BUCKET_ID="b"*20


class Mock:
    def __init__(self,existing=True):
        self.bucket={"id":BUCKET,"resourceId":BUCKET_ID,"name":BUCKET,"folderId":FOLDER,"maxSize":str(MAX_SIZE),
                     "defaultStorageClass":"STANDARD","versioning":"VERSIONING_DISABLED",
                     "anonymousAccessFlags":{},"acl":{"grants":[]}}
        self.exists=existing
        self.rows=[]
        self.calls=[]
        self.list_denied=False
        self.list_has_bucket=False
        self.public=False
        self.deny_create=False
        self.deny_roles=False
    def control(self,method,url,body=None):
        self.calls.append((method,url,body))
        if url==RM+"/folders/"+FOLDER:return 200,{"id":FOLDER,"cloudId":"c"*20}
        if url==RM+"/clouds/"+"c"*20:return 200,{"id":"c"*20,"organizationId":"d"*20}
        if url.startswith(RM) or url.startswith(ORG):
            return 200,{"accessBindings":[{"roleId":"viewer","subject":{"id":"allUsers","type":"system"}}]} if self.public else {}
        if url==META:return (200,copy.deepcopy(self.bucket)) if self.exists else (404,{})
        if url.startswith(STORAGE+"?"):
            return (403,{}) if self.list_denied else (200,{"buckets":[{"name":BUCKET,"folderId":FOLDER}]} if self.list_has_bucket else {})
        if method=="POST" and url==STORAGE:
            if self.deny_create:return 403,{}
            assert body==CREATE
            self.exists=True
            return 200,{"done":True}
        if method=="GET" and url==STORAGE+"/"+BUCKET_ID+":listAccessBindings?pageSize=100":
            return 200,{"accessBindings":copy.deepcopy(self.rows)}
        if method=="GET" and url.startswith(IAM):
            return 200,{"id":url.split("/")[-1],"folderId":FOLDER}
        if method=="PATCH" and url==STORAGE+"/"+BUCKET_ID+":updateAccessBindings":
            if self.deny_roles:return 403,{}
            for d in body["accessBindingDeltas"]:
                assert d["action"]=="ADD"
                row=d["accessBinding"]
                assert (row["subject"]["id"],row["roleId"]) in REQUIRED
                assert row["subject"]["type"]=="serviceAccount"
                self.rows.append(copy.deepcopy(row))
            return 200,{"done":True}
        raise AssertionError((method,url))
    def mutations(self):
        return [(m,u) for m,u,_ in self.calls if m!="GET"]


class Tests(unittest.TestCase):
    def test_first_prepare_and_idempotent_schedule(self):
        m=Mock(False)
        prepare(m.control,True)
        self.assertEqual(m.mutations(),[("POST",STORAGE),("PATCH",STORAGE+"/"+BUCKET_ID+":updateAccessBindings")])
        self.assertEqual(direct_pairs(m.rows),REQUIRED)
        m.calls.clear()
        prepare(m.control,False)
        self.assertEqual(m.mutations(),[])
    def test_schedule_cannot_create_or_grant(self):
        for existing in (True,False):
            m=Mock(existing)
            with self.assertRaises(Blocked):
                prepare(m.control,False)
            self.assertEqual(m.mutations(),[])
    def test_404_is_not_enough_to_create(self):
        for prop in ("list_denied","list_has_bucket","public"):
            m=Mock(False)
            setattr(m,prop,True)
            with self.assertRaises(Blocked):
                prepare(m.control,True)
            self.assertEqual(m.mutations(),[])
    def test_existing_unexpected_bucket_not_reconfigured(self):
        for change in ({"resourceId":None},{"maxSize":"0"},{"folderId":"other"},{"anonymousAccessFlags":{"read":True}},{"versioning":"VERSIONING_ENABLED"},{"policy":{"x":"y"}}):
            m=Mock()
            m.bucket.update(change)
            with self.assertRaises(Blocked):
                prepare(m.control,True)
            self.assertEqual(m.mutations(),[])
    def test_console_capacity_and_default_private_metadata(self):
        for size in (2*1024**2,16*1024**2,171798691,1000000000,1024**3):
            m=Mock()
            m.bucket["maxSize"]=str(size)
            m.bucket.pop("anonymousAccessFlags")
            m.bucket.pop("versioning")
            self.assertEqual(validate_bucket(m.bucket),BUCKET_ID)
        for size in (0,1,1024**3+1,16*1024**3):
            m=Mock()
            m.bucket["maxSize"]=str(size)
            with self.assertRaises(Blocked):
                validate_bucket(m.bucket)

    def test_permission_denial_does_not_expand_scope(self):
        m=Mock(False);m.deny_create=True
        with self.assertRaisesRegex(Blocked,"HTTP 403"):
            prepare(m.control,True)
        self.assertEqual(m.mutations(),[("POST",STORAGE)])
        m=Mock();m.deny_roles=True
        with self.assertRaisesRegex(Blocked,"HTTP 403"):
            prepare(m.control,True)
        self.assertEqual(m.mutations(),[("PATCH",STORAGE+"/"+BUCKET_ID+":updateAccessBindings")])
    def test_public_bucket_binding_blocks_assignment(self):
        m=Mock()
        m.rows=[{"roleId":"viewer","subject":{"id":"allAuthenticatedUsers","type":"system"}}]
        with self.assertRaises(Blocked):
            prepare(m.control,True)
        self.assertEqual(m.mutations(),[])


if __name__=="__main__":
    unittest.main()
