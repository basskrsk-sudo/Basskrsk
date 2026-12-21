"""Add a pinned version to the existing private PDF function; no new resources or IAM writes."""
import base64
import hashlib
import json
import os
import sys
import urllib.parse as u
from pathlib import Path
from analytics_pdf_cloud_trial import (
    FUNCTIONS, MEMORY, TIMEOUT, MAX_BUNDLE, MAX_PDF, TrialError, CloudHTTPError,
    require, request, auth, run_identity, wait, inspection_label, valid_id, scope_private,
)
from owner_pdf_cloud_deploy import NAME, TAG, ENV, same, labels_for, verify_version
from owner_pdf_bind_invoker import FID, DEPLOY_RUN, INVOKER_ID, ROLE, verify_scopes
from reserve_rollout_preflight import access_rows
from owner_pdf_v2_deploy import verify_v2 as verify_previous_v2, fixture as previous_fixture

NEW_TAG = "owner-pdf-v3"
DIRECT = FUNCTIONS + "/functions/" + FID
BINDING = {"roleId": ROLE, "subject": {"type": "serviceAccount", "id": INVOKER_ID}}

def approved_run(env):
    require(env.get("HM_OWNER_PDF_V3_CONFIRMED") == "true"
            and all(env.get(k) == "false" for k in ("HM_PDF_TRIAL_CONFIRMED",
                "HM_OWNER_PDF_DEPLOY_CONFIRMED", "HM_OWNER_PDF_BIND_CONFIRMED",
                "HM_OWNER_PDF_V2_CONFIRMED", "HM_PUBLIC_MEDIA_CONFIRMED")),
            "Select only owner_v3 after checking the common free budget")
    run_identity({**env, "HM_PDF_TRIAL_CONFIRMED": "true"})

def version_url(tag):
    return FUNCTIONS + "/versions:byTag?" + u.urlencode({"functionId": FID, "tag": tag})

def verify_access(get):
    require(same(get(DIRECT), NAME, labels_for(DEPLOY_RUN), FID), "Owner PDF function identity changed")
    verify_scopes(get, INVOKER_ID)
    acl = get(DIRECT + ":listAccessBindings?pageSize=100")
    require(scope_private(acl, True) and access_rows(acl) == [BINDING],
            "Unexpected direct PDF access; no roles changed")

def verify_v3(get, vid):
    v = get(version_url(NEW_TAG))
    require(v.get("id") == vid and v.get("functionId") == FID
            and v.get("status") == "ACTIVE" and NEW_TAG in v.get("tags", [])
            and v.get("runtime") == "nodejs22" and v.get("entrypoint") == "index.handler"
            and v.get("environment") == ENV and str(v.get("resources", {}).get("memory")) == MEMORY
            and v.get("executionTimeout") == TIMEOUT and str(v.get("concurrency")) == "1"
            and v.get("logOptions", {}).get("disabled") is True
            and not any(v.get(k) for k in ("serviceAccountId", "secrets", "namedServiceAccounts",
                "connectivity", "storageMounts", "mounts", "asyncInvocationConfig")),
            "New version configuration not verified")

def fixture():
    x = previous_fixture()
    x["action"] = "owner-operational-v3"
    x["report"] = {"summary": x["report"], "decade_units": {"current": 21, "previous": 12},
                   "points": [{"name": "Тестовая точка А", "sales": 2, "revenue": 1000}],
                   "products": [{"name": "Лёгкое говяжье", "weight": "50 г", "units": 10}]}
    return x

def validate_response(response, payload):
    require(response.get("statusCode") == 200 and isinstance(response.get("body"), str),
            "Operational acceptance request failed")
    j = json.loads(response["body"])
    require(j.get("ok") is True and j.get("synthetic") is False
            and j.get("requestId") == payload["requestId"] and j.get("period") == "2026-12-20"
            and j.get("pages") == 4, "Wrong operational result")
    encoded = j.get("pdfBase64", "")
    require(isinstance(encoded, str) and len(encoded) <= 4 * ((MAX_PDF + 2) // 3), "Oversized PDF")
    pdf = base64.b64decode(encoded, validate=True)
    require(1000 <= len(pdf) <= MAX_PDF and pdf.startswith(b"%PDF-")
            and j.get("bytes") == len(pdf) and j.get("sha256") == hashlib.sha256(pdf).hexdigest(),
            "Operational PDF integrity failed")
    return pdf

def deploy(call, bundle, output):
    def get(url):
        return call(url, label=inspection_label(url))
    require(bundle.is_file() and 0 < bundle.stat().st_size <= MAX_BUNDLE, "Missing or oversized candidate archive")
    verify_access(get)
    old = get(version_url(TAG))
    require(valid_id(old.get("id")), "Existing v1 is not verified")
    verify_version(get, FID, old["id"])
    prev = get(version_url("owner-pdf-v2"))
    require(valid_id(prev.get("id")), "Existing v2 not verified")
    verify_previous_v2(get, prev["id"])
    try:
        get(version_url(NEW_TAG))
    except CloudHTTPError as error:
        require(error.status == 404, "Cannot verify absence of v3")
    else:
        raise TrialError("Version v3 already exists; inspect it, no overwrite or invocation")
    version = wait(get, call(FUNCTIONS + "/versions", {
        "functionId": FID, "runtime": "nodejs22", "entrypoint": "index.handler",
        "description": "Owner operational PDF v3",
        "resources": {"memory": MEMORY}, "executionTimeout": TIMEOUT, "concurrency": "1",
        "content": base64.b64encode(bundle.read_bytes()).decode(), "environment": ENV,
        "tag": [NEW_TAG], "logOptions": {"disabled": True}}, label="Create one pinned operational version"))
    require(version.get("functionId") == FID and valid_id(version.get("id")), "New version identity not confirmed")
    verify_access(get)
    verify_version(get, FID, old["id"])
    verify_previous_v2(get, prev["id"])
    verify_v3(get, version["id"])
    payload = fixture()
    response = call("https://functions.yandexcloud.net/" + FID + "?" + u.urlencode({"tag": NEW_TAG, "integration": "raw"}),
                    payload, label="One artificial operational acceptance invocation")
    pdf = validate_response(response, payload)
    output.write_bytes(pdf)
    print(json.dumps({"functionId": FID, "v1Preserved": True, "v2Preserved": True, "versionTag": NEW_TAG,
                      "bytes": len(pdf), "fixtureOnly": True, "billingVerified": False}), flush=True)

def main():
    approved_run(os.environ)
    root = Path(os.environ["RUNNER_TEMP"])
    iam = auth({**os.environ, "HM_PDF_TRIAL_CONFIRMED": "true"})
    deploy(lambda url, data=None, **kw: request(url, iam, data, **kw),
           root / "owner-v3-input" / "analytics-pdf-owner-v3.zip", root / "owner-v3-cloud-fixture.pdf")

if __name__ == "__main__":
    try:
        main()
    except Exception as error:
        print("Operational deployment stopped: " + (str(error) if isinstance(error, TrialError) else type(error).__name__)
              + ". No rollback deletion or retagging; inspect only owner-pdf-v3 if creation was attempted.", file=sys.stderr)
        sys.exit(1)
