import base64
import hashlib
import json
import tempfile
import unittest
from pathlib import Path
from analytics_pdf_cloud_trial import (trial, run_identity, validate_pdf, TrialError,
    REPO, WORKFLOW, FOLDER, FUNCTIONS, RM, ORG, QUOTA, CloudHTTPError, inspection_label)

FID="d4e"+"f"*17
VID="d4e"+"v"*17
CLOUD="b1g"+"c"*17
ORGID="bpf"+"o"*17
NAME="hm-analytics-pdf-pilot-123"
LABELS={"project":"hvostmarket","purpose":"analytics-pdf-pilot","run":"123"}
PDF=b"%PDF-1.4\n"+b"x"*1200

class Mock:
    def __init__(self):
        self.row=None
        self.version=None
        self.calls=[]
        self.full=False
        self.public=False
        self.wrong_version=False
        self.fail_invoke=False
        self.fail_identity=False
        self.quota_status=None
        self.folder_count=0
        self.privacy_denied=False
        self.create_denied=False
    def __call__(self,url,data=None,method=None,label=None):
        self.calls.append((url,data,method))
        if url==RM+"/folders/"+FOLDER:return {"id":FOLDER,"cloudId":CLOUD}
        if url==RM+"/clouds/"+CLOUD:return {"id":CLOUD,"organizationId":ORGID}
        if ":listAccessBindings?" in url:
            if self.privacy_denied:raise CloudHTTPError(label,403)
            return {"accessBindings":[{"subject":{"id":"allUsers","type":"system"},"roleId":"viewer"}]} if self.public else {}
        if url.startswith(QUOTA+"?"):
            if self.quota_status:raise CloudHTTPError(label,self.quota_status)
            return {"quotaId":"serverless.functions.count","limit":10,"usage":10 if self.full else 8}
        if url.startswith(FUNCTIONS+"/functions?"):
            rows=[{"id":"d4e"+str(i).zfill(17),"folderId":FOLDER,"name":"existing-"+str(i)} for i in range(self.folder_count)]
            return {"functions":rows+([self.row] if self.row else [])}
        if url==FUNCTIONS+"/functions" and data:
            if self.create_denied:raise CloudHTTPError(label,429)
            self.row={"id":FID,**data}
            return {"done":True,"response":self.row}
        if url==FUNCTIONS+"/versions" and data:
            self.version={"id":VID,"status":"ACTIVE","tags":["$latest"],**data}
            self.version.pop("content")
            return {"done":True,"response":self.version}
        if url.startswith(FUNCTIONS+"/versions:byTag?"):
            return {**self.version,**({"logOptions":{"disabled":False}} if self.wrong_version else {})}
        if url==FUNCTIONS+"/functions/"+FID:
            if method=="DELETE":
                self.row=None
                return {"done":True,"response":{}}
            return {**self.row,**({"name":"other"} if self.fail_identity else {})}
        if url.startswith("https://functions.yandexcloud.net/"):
            if self.fail_invoke:raise TrialError("Timeout")
            return {"statusCode":200,"body":json.dumps({"ok":True,"synthetic":True,"pages":6,"bytes":len(PDF),
                "sha256":hashlib.sha256(PDF).hexdigest(),"durationMs":123,"rssMiB":91,
                "pdfBase64":base64.b64encode(PDF).decode()})}
        raise AssertionError("Unexpected call")
    def invokes(self):
        return [x for x in self.calls if x[0].startswith("https://functions.yandexcloud.net/")]
    def writes(self):
        return [x for x in self.calls if x[1] is not None or x[2]=="DELETE"]

class TrialTests(unittest.TestCase):
    def setUp(self):
        self.tmp=tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.bundle=Path(self.tmp.name)/"test.zip"
        self.bundle.write_bytes(b"fixture")
        self.output=Path(self.tmp.name)/"test.pdf"
    def run_trial(self,cloud):
        return trial(cloud,self.bundle,NAME,self.output)
    def test_only_approved_manual_main_first_attempt(self):
        env={"GITHUB_REPOSITORY":REPO,"GITHUB_REF":"refs/heads/main","GITHUB_WORKFLOW_REF":WORKFLOW,
             "GITHUB_EVENT_NAME":"workflow_dispatch","GITHUB_RUN_ATTEMPT":"1","HM_PDF_TRIAL_CONFIRMED":"true",
             "GITHUB_RUN_ID":"123"}
        self.assertEqual(run_identity(env),NAME)
        for k,v in [("GITHUB_EVENT_NAME","push"),("GITHUB_RUN_ATTEMPT","2"),
                    ("GITHUB_REF","refs/heads/test"),("HM_PDF_TRIAL_CONFIRMED","false")]:
            with self.assertRaises(TrialError):run_identity({**env,k:v})
    def test_exactly_one_invocation_then_cleanup(self):
        c=Mock()
        result=self.run_trial(c)
        self.assertEqual(len(c.invokes()),1)
        self.assertEqual(self.output.read_bytes(),PDF)
        self.assertTrue(result["synthetic"])
        self.assertIsNone(c.row)
        self.assertEqual(len(c.writes()),4)
        self.assertEqual(c.invokes()[0][1],{"action":"synthetic-pdf"})
        self.assertFalse(any(k in c.version for k in ("serviceAccountId","secrets","connectivity")))
    def test_quota_or_public_inheritance_blocks_all_writes(self):
        for field in ("full","public"):
            c=Mock();setattr(c,field,True)
            with self.assertRaises(TrialError):self.run_trial(c)
            self.assertEqual(c.writes(),[])
    def test_existing_name_never_reused_or_removed(self):
        c=Mock();c.row={"id":FID,"folderId":FOLDER,"name":NAME,"labels":LABELS}
        with self.assertRaises(TrialError):self.run_trial(c)
        self.assertEqual(c.writes(),[])
    def test_invalid_config_blocks_invocation_and_cleans_up(self):
        c=Mock();c.wrong_version=True
        with self.assertRaises(TrialError):self.run_trial(c)
        self.assertEqual(c.invokes(),[])
        self.assertIsNone(c.row)
    def test_timeout_no_retry_and_cleanup(self):
        c=Mock();c.fail_invoke=True
        with self.assertRaises(TrialError):self.run_trial(c)
        self.assertEqual(len(c.invokes()),1)
        self.assertIsNone(c.row)
    def test_identity_change_never_deletes(self):
        c=Mock();c.fail_identity=True
        with self.assertRaises(TrialError):self.run_trial(c)
        self.assertEqual(c.invokes(),[])
        self.assertFalse(any(x[2]=="DELETE" for x in c.calls))
    def test_quota_view_forbidden_only_allows_one_guarded_create(self):
        c=Mock();c.quota_status=403;c.folder_count=8
        self.assertTrue(self.run_trial(c)["ok"])
        self.assertEqual(len([x for x in c.calls if x[0]==FUNCTIONS+"/functions" and x[1]]),1)
        self.assertEqual(len(c.invokes()),1)
        self.assertIsNone(c.row)
    def test_quota_fallback_stops_near_nominal_folder_capacity(self):
        c=Mock();c.quota_status=403;c.folder_count=9
        with self.assertRaisesRegex(TrialError,"at least 9"):self.run_trial(c)
        self.assertEqual(c.writes(),[])
    def test_provider_rejection_never_retried(self):
        c=Mock();c.quota_status=403;c.create_denied=True
        with self.assertRaisesRegex(TrialError,"HTTP 429"):self.run_trial(c)
        self.assertEqual(len(c.writes()),1)
        self.assertEqual(c.invokes(),[])
    def test_other_quota_errors_or_privacy_denials_fail_closed(self):
        c=Mock();c.quota_status=500
        with self.assertRaisesRegex(TrialError,"Function-count quota read: HTTP 500"):self.run_trial(c)
        self.assertEqual(c.writes(),[])
        c=Mock();c.privacy_denied=True
        with self.assertRaisesRegex(TrialError,"Folder access bindings: HTTP 403"):self.run_trial(c)
        self.assertEqual(c.writes(),[])
    def test_labels_do_not_expose_raw_paths(self):
        self.assertEqual(inspection_label(QUOTA+"?resource.id=secret"),"Function-count quota read")
        self.assertEqual(inspection_label(ORG+"secret:listAccessBindings?pageSize=100"),"Organization access bindings")
    def test_bad_pdf_not_accepted(self):
        with self.assertRaises(TrialError):validate_pdf({"statusCode":200,"body":"{}"})

if __name__=="__main__":unittest.main()
