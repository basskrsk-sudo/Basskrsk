"""Publish exactly one compact version of the already deployed settlement PDF.

The v1, v2 and v3 tags remain callable throughout. No new function, ACL, key, account,
schedule, scaling policy, delete or retag operations. Synthetic data only.
The wire protocol action remains settlement-pdf-v1 for all renderer tags.
"""
import base64
import json
import os
import sys
import urllib.parse as u
from pathlib import Path
import settlement_pdf_deploy as d

FID = "d4eokgprmong5004n9dt"
V1 = "d4eab7ajb93g44ssmp46"
V1_DIGEST = "c11d6ea753d1ad830bda023305f61405e0329b52a471c36978e260ee66185937"
V2 = "d4ebtgnejgc9dc05novb"
V2_DIGEST = "6a4782c6b48f9b03f667af91290e229c0d5707f1721b0ffd0f271181ad5e9c36"
V2_TAG = "settlement-pdf-v2"
V3 = "d4eoqqrl8t7l8b9ql3oq"
V3_DIGEST = "b9ee20aef116f5a2416f23b8ea73f5752cc1c6361560f7a619adafbf64ef986c"
V3_TAG = "settlement-pdf-v3"
TAG = "settlement-pdf-v4"
PREVIOUS = {V1, V2, V3}

def verify_original(get):
    d.verify_scope(get)
    d.verify_function(get, FID, bound=True)
    old = get(d.version_url(FID))
    d.verify_version(old, FID, "Settlement PDF on demand v1; SHA256 " + V1_DIGEST)
    d.require(old["id"] == V1, "Original PDF version identity changed")
    current = get(d.version_url(FID, V2_TAG))
    d.verify_version(current, FID, "Settlement PDF on demand v2; SHA256 " + V2_DIGEST, V2_TAG)
    d.require(current["id"] == V2, "Working PDF v2 identity changed")
    working = get(d.version_url(FID, V3_TAG))
    d.verify_version(working, FID, "Settlement PDF on demand v3; SHA256 " + V3_DIGEST, V3_TAG)
    d.require(working["id"] == V3, "Working PDF v3 identity changed")
    return old

def provision(call, bundle, payload):
    digest = d.digest_bundle(bundle)
    d.checked_fixture(payload)
    get = lambda url: call(url, label=d.label(url))
    verify_original(get)
    description = "Settlement PDF on demand v4; SHA256 " + digest
    result = get(d.FUNCTIONS + "/versions?" + u.urlencode({"functionId": FID, "pageSize": "100"}))
    rows = result.get("versions", [])
    d.require(not result.get("nextPageToken") and isinstance(rows, list) and 3 <= len(rows) <= 4 and
              all(isinstance(v, dict) and v.get("functionId") == FID and d.valid_id(v.get("id")) for v in rows) and
              len({v["id"] for v in rows}) == len(rows) and PREVIOUS <= {v["id"] for v in rows},
              "Unexpected version inventory; no changes")
    other = [v for v in rows if v["id"] not in PREVIOUS]
    if other:
        version = get(d.version_url(FID, TAG))
        d.verify_version(version, FID, description, TAG)
        d.require(version["id"] == other[0]["id"], "Existing v4 version differs; no overwrite")
    else:
        version = d.wait(get, call(d.FUNCTIONS + "/versions", {
            "functionId": FID, "runtime": "nodejs22", "entrypoint": "index.handler",
            "description": description, "resources": {"memory": d.MEMORY},
            "executionTimeout": d.TIMEOUT, "concurrency": "1",
            "content": base64.b64encode(bundle).decode(), "environment": d.ENV,
            "tag": [TAG], "logOptions": {"disabled": True}
        }, label="Create one compact private PDF version v4"))
        d.require(version.get("functionId") == FID and d.valid_id(version.get("id")) and
                  version["id"] not in PREVIOUS, "New v4 identity not confirmed")
    verify_original(get)
    actual = get(d.version_url(FID, TAG))
    d.verify_version(actual, FID, description, TAG)
    d.require(actual["id"] == version["id"] and actual["id"] not in PREVIOUS, "v4 identity changed")
    response = call("https://functions.yandexcloud.net/" + FID + "?" +
                    u.urlencode({"tag": TAG, "integration": "raw"}), payload,
                    label="Synthetic compact PDF acceptance")
    pdf = d.check_pdf(response, payload)
    verify_original(get)
    actual = get(d.version_url(FID, TAG))
    d.verify_version(actual, FID, description, TAG)
    d.require(actual["id"] == version["id"], "v4 changed during acceptance")
    return {"functionId": FID, "versionId": actual["id"], "tag": TAG,
            "bundleDigest": digest, "v1Preserved": True, "v2Preserved": True, "v3Preserved": True, "privateVerified": True,
            "directBindingVerified": True, "syntheticPdfVerified": True,
            "billingVerified": False, "runtimeKeyVerified": False}, pdf

def main():
    d.approved(os.environ)
    root = Path(os.environ["RUNNER_TEMP"])
    bundle = (root / "settlement-pdf-input" / "settlement-pdf.zip").read_bytes()
    payload = json.loads((root / "settlement-pdf-input" / "settlement-fixture.json").read_text())
    d.digest_bundle(bundle)
    d.checked_fixture(payload)
    iam = d.auth({**os.environ, "HM_PUBLIC_MEDIA_CONFIRMED": "true"})
    status, pdf = provision(lambda url, data=None, **kw: d.request(url, iam, data, **kw), bundle, payload)
    (root / "settlement-cloud-fixture.pdf").write_bytes(pdf)
    (root / "settlement-pdf-connection.json").write_text(json.dumps(status, sort_keys=True))
    print("VERIFIED_SETTLEMENT_PDF_V4=" + json.dumps(status, sort_keys=True), flush=True)

if __name__ == "__main__":
    try:
        main()
    except Exception as e:
        print("Compact settlement PDF stopped: " + (str(e) if isinstance(e, d.TrialError) else type(e).__name__) +
              ". Existing v1, v2 and v3 are not retagged or deleted; no IAM or function writes.", file=sys.stderr)
        sys.exit(1)
