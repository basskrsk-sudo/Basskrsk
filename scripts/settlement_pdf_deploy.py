"""Create or resume exactly one dedicated, private, on-demand PDF function.
Only the explicitly selected manual main workflow can run it. Do not touch
retired or payment resources, create keys/accounts, grant inherited access,
enable public access, set schedules, or transmit actual partner data.
"""
import base64
import hashlib
import io
import json
import math
import os
import sys
import urllib.parse as u
import zipfile
from pathlib import Path
from cloud_media_auth import (auth, require, run_identity, request, wait,
    CloudHTTPError, TrialError)
from reserve_rollout_preflight import FOLDER, FUNCTIONS, RM, ORG, access_rows, scope_private, valid_id

NAME = "hvostmarket-settlement-pdf"
DESCRIPTION = "Private on-demand settlement PDF"
SA = "aje57ev86nf6p6fihdh3"
SA_NAME = "hm-owner-pdf-invoker"
RETIRED = "d4efheiubajqjon8ie24"
ACCOUNTS = "https://iam.api.cloud.yandex.net/iam/v1/serviceAccounts"
QUOTA = "https://quota-manager.api.cloud.yandex.net/quota-manager/v1/quotaLimits/serverless.functions.count"
TAG = "settlement-pdf-v1"
ENV = {"HM_SETTLEMENT_PDF_ENABLED": "1"}
BINDING = {"roleId": "functions.functionInvoker", "subject": {"type": "serviceAccount", "id": SA}}
LABELS = {"project": "hvostmarket", "purpose": "settlement-pdf", "managed": "github-v1"}
MEMORY = "268435456"
TIMEOUT = "20s"
MAX_BUNDLE = 3500000
FILES = {"index.js", "contract.cjs", "package.json", "package-lock.json", "fonts/DejaVuSans.ttf",
         "fonts/DejaVuSans-Bold.ttf", "fonts/LICENSE"}

def approved(env):
    require(env.get("HM_SETTLEMENT_PDF_DEPLOY_CONFIRMED") == "true" and
            env.get("HM_PUBLIC_MEDIA_CONFIRMED") == "false" and env.get("HM_PUBLIC_MEDIA_AUDIT_CONFIRMED") == "false",
            "Select only settlement_pdf_deploy")
    run_identity({**env, "HM_PUBLIC_MEDIA_CONFIRMED": "true"})

def digest_bundle(bundle):
    require(isinstance(bundle, bytes) and 0 < len(bundle) < MAX_BUNDLE, "Bundle exceeds limit")
    with zipfile.ZipFile(io.BytesIO(bundle)) as z:
        rows = [r for r in z.infolist() if not r.is_dir()]
        require(len(rows) == len(FILES) and {r.filename for r in rows} == FILES and
                sum(r.file_size for r in rows) <= 8_000_000, "Unexpected bundle contents")
        digest = hashlib.sha256()
        for row in sorted(rows, key=lambda r: r.filename):
            digest.update(row.filename.encode() + b"\0" + hashlib.sha256(z.read(row)).digest())
        return digest.hexdigest()

def direct(fid):
    require(valid_id(fid) and fid != RETIRED, "Invalid dedicated function ID")
    return FUNCTIONS + "/functions/" + fid

def version_url(fid, tag=TAG):
    return FUNCTIONS + "/versions:byTag?" + u.urlencode({"functionId": fid, "tag": tag})

def inventory(get):
    response = get(FUNCTIONS + "/functions?" + u.urlencode({"folderId": FOLDER, "pageSize": "100"}))
    rows = response.get("functions", [])
    require(not response.get("nextPageToken") and isinstance(rows, list) and len(rows) <= 100 and
            all(isinstance(r, dict) and r.get("folderId") == FOLDER and valid_id(r.get("id")) for r in rows) and
            len({r["id"] for r in rows}) == len(rows), "Incomplete function inventory")
    return rows

def same_function(f, fid=None):
    return (valid_id(f.get("id")) and f["id"] != RETIRED and
            (fid is None or f["id"] == fid) and f.get("folderId") == FOLDER and
            f.get("name") == NAME and f.get("description") == DESCRIPTION and f.get("labels") == LABELS)

def read_invoker(get):
    # The previously owner-confirmed ID is pinned, but inability to read
    # its current metadata must never be treated as proof of identity.
    try:
        account = get(ACCOUNTS + "/" + SA)
    except CloudHTTPError as e:
        if e.status == 403:
            print("Dedicated invoker metadata not readable (403); stage the private renderer without granting unverified access.", flush=True)
            return False
        if e.status == 404:
            raise TrialError("Previous dedicated PDF invoker not found; configure a dedicated invoker before creating a function") from None
        raise
    require(account.get("id") == SA and account.get("folderId") == FOLDER and account.get("name") == SA_NAME,
            "Previous dedicated PDF invoker identity not confirmed")
    return True

def verify_scope(get):
    folder = get(RM + "/folders/" + FOLDER)
    require(folder.get("id") == FOLDER and valid_id(folder.get("cloudId")), "Folder identity not confirmed")
    cloud = get(RM + "/clouds/" + folder["cloudId"])
    require(cloud.get("id") == folder["cloudId"] and valid_id(cloud.get("organizationId")), "Cloud identity not confirmed")
    for p in (RM + "/folders/" + FOLDER, RM + "/clouds/" + cloud["id"], ORG + cloud["organizationId"]):
        r = get(p + ":listAccessBindings?pageSize=100")
        require(scope_private(r) and all(b["subject"]["id"] != SA for b in access_rows(r)),
                "Inherited access is public or invoker has broad permissions")
    return cloud["id"]

def check_quota(get, cloud, count):
    try:
        q = get(QUOTA + "?" + u.urlencode({"resource.id": cloud, "resource.type": "resource-manager.cloud"}))
    except CloudHTTPError as e:
        if e.status != 403:
            raise
        # The quota viewer role is separate from the existing deployment
        # rights. Never expand rights; allow one create with conservative headroom.
        require(count <= 8, "Function quota not visible and conservative headroom not confirmed")
        print("Function quota read forbidden; one create only, billing not verified.", flush=True)
        return
    limit, usage = q.get("limit"), q.get("usage")
    require(q.get("quotaId") == "serverless.functions.count" and type(limit) in (int, float) and
            type(usage) in (int, float) and math.isfinite(limit) and math.isfinite(usage) and
            0 <= usage <= limit and limit - usage >= 1, "No verified free function slot")

def verify_function(get, fid, *, bound=False):
    require(same_function(get(direct(fid)), fid), "Dedicated function identity not confirmed")
    r = get(direct(fid) + ":listAccessBindings?pageSize=100")
    rows = access_rows(r)
    require(scope_private(r, True) and (rows == [BINDING] if bound else rows in ([], [BINDING])),
            "Unexpected direct access; no grants made")
    scaling = get(direct(fid) + "/scalingPolicies?pageSize=100")
    require(not scaling.get("nextPageToken") and scaling.get("scalingPolicies", []) == [],
            "Unexpected scaling policy; no warm instances are allowed")
    return rows

def ensure_function(get, call, cloud):
    rows = inventory(get)
    matches = [r for r in rows if r.get("name") == NAME]
    require(len(matches) <= 1, "Duplicate dedicated function name; inspect manually")
    if matches:
        f = matches[0]
        require(same_function(f), "Existing name does not belong to this deployment; no writes")
    else:
        check_quota(get, cloud, len(rows))
        f = wait(get, call(FUNCTIONS + "/functions", {"folderId": FOLDER, "name": NAME,
            "description": DESCRIPTION, "labels": LABELS}, label="Create one dedicated private PDF function"))
        require(same_function(f), "New function identity not confirmed; inspect console before retry")
    fid = f["id"]
    verify_function(get, fid)
    print("Dedicated settlement PDF function ID: " + fid, flush=True)
    return fid

def verify_version(v, fid, description, tag=TAG):
    require(v.get("functionId") == fid and valid_id(v.get("id")) and v.get("status") == "ACTIVE" and
            tag in v.get("tags", []) and v.get("runtime") == "nodejs22" and v.get("entrypoint") == "index.handler" and
            v.get("description") == description and v.get("environment") == ENV and
            str(v.get("resources", {}).get("memory")) == MEMORY and v.get("executionTimeout") == TIMEOUT and
            str(v.get("concurrency")) == "1" and v.get("logOptions", {}).get("disabled") is True and
            not any(v.get(k) for k in ("serviceAccountId", "secrets", "namedServiceAccounts", "connectivity",
                                       "storageMounts", "mounts", "asyncInvocationConfig")),
            "Private PDF version settings or candidate digest not confirmed")

def ensure_version(get, call, fid, bundle, digest):
    description = "Settlement PDF on demand v1; SHA256 " + digest
    result = get(FUNCTIONS + "/versions?" + u.urlencode({"functionId": fid, "pageSize": "100"}))
    rows = result.get("versions", [])
    require(not result.get("nextPageToken") and isinstance(rows, list) and len(rows) <= 1 and
            all(isinstance(v, dict) and v.get("functionId") == fid and valid_id(v.get("id")) for v in rows),
            "Unexpected version inventory; no overwrite")
    if rows:
        v = get(version_url(fid))
        verify_version(v, fid, description)
        require(v["id"] == rows[0]["id"], "Existing version identity changed")
        return v
    v = wait(get, call(FUNCTIONS + "/versions", {"functionId": fid, "runtime": "nodejs22",
        "entrypoint": "index.handler", "description": description, "resources": {"memory": MEMORY},
        "executionTimeout": TIMEOUT, "concurrency": "1", "content": base64.b64encode(bundle).decode(),
        "environment": ENV, "tag": [TAG], "logOptions": {"disabled": True}}, label="Create one private tagged PDF version"))
    require(v.get("functionId") == fid and valid_id(v.get("id")), "New version identity not confirmed")
    actual = get(version_url(fid))
    verify_version(actual, fid, description)
    require(actual["id"] == v["id"], "Version identity changed")
    return actual

def ensure_binding(get, call, fid, identity_read):
    rows = verify_function(get, fid)
    if rows == [BINDING]:
        return True
    if not identity_read:
        # No grant for a subject that the deploy identity cannot verify.
        # The owner may assign this single role in the console.
        return False
    try:
        wait(get, call(direct(fid) + ":updateAccessBindings", {"accessBindingDeltas": [
            {"action": "ADD", "accessBinding": BINDING}]}, label="Grant only dedicated PDF functionInvoker"))
    except CloudHTTPError as e:
        if e.status != 403:
            raise
        # The old rollout encountered this same missing grant privilege.
        # Do not expand the deployment identity's permissions or retry.
        print("Direct invoker grant forbidden (403); check current ACL and request only the function-level assignment.", flush=True)
        return verify_function(get, fid) == [BINDING]
    verify_function(get, fid, bound=True)
    return True

def checked_fixture(payload):
    require(isinstance(payload, dict) and payload.get("action") == TAG and
            payload.get("report", {}).get("recipient") == "Тестовый получатель" and
            isinstance(payload.get("requestId"), str), "Only synthetic fixture is permitted")
    return payload

def check_pdf(response, payload):
    require(response.get("statusCode") == 200 and isinstance(response.get("body"), str), "Synthetic PDF failed")
    result = json.loads(response["body"])
    require(result.get("ok") is True and result.get("requestId") == payload["requestId"] and
            result.get("start") == payload["report"]["period"]["start"] and
            result.get("end") == payload["report"]["period"]["end"] and
            type(result.get("pages")) is int and 1 <= result["pages"] <= 45, "Synthetic identity mismatch")
    pdf = base64.b64decode(result["pdfBase64"], validate=True)
    require(1000 <= len(pdf) <= 1048576 and pdf.startswith(b"%PDF-") and result.get("bytes") == len(pdf) and
            result.get("sha256") == hashlib.sha256(pdf).hexdigest(), "Synthetic integrity mismatch")
    return pdf

def label(url):
    if url.startswith(ACCOUNTS + "/"): return "Dedicated invoker identity"
    if url.startswith(QUOTA + "?"): return "Function-count quota"
    if url.startswith(FUNCTIONS + "/functions?"): return "Folder function inventory"
    if url.startswith(FUNCTIONS + "/versions"): return "Dedicated version inventory or identity"
    if ":listAccessBindings" in url: return "Private resource access bindings"
    if "/scalingPolicies?" in url: return "Dedicated function scaling"
    if url.startswith(FUNCTIONS + "/functions/"): return "Dedicated function identity"
    if url.startswith(RM + "/folders/"): return "Folder identity"
    if url.startswith(RM + "/clouds/"): return "Cloud identity"
    if url.startswith("https://operation.api.cloud.yandex.net/operations/"): return "Cloud operation status"
    return "Private resource read"

def provision(call, bundle, payload):
    digest = digest_bundle(bundle)
    checked_fixture(payload)
    get = lambda url: call(url, label=label(url))
    identity_read = read_invoker(get)
    cloud = verify_scope(get)
    fid = ensure_function(get, call, cloud)
    # No existing business resource is modified, even if an earlier run failed.
    verify_scope(get)
    verify_function(get, fid)
    v = ensure_version(get, call, fid, bundle, digest)
    verify_scope(get)
    # Test the renderer with synthetic data even if the private runtime
    # invoker cannot yet be bound. The deploying identity already has
    # its own authorized access; the function is never made public.
    response = call("https://functions.yandexcloud.net/" + fid + "?" +
        u.urlencode({"tag": TAG, "integration": "raw"}), payload, label="Synthetic acceptance only")
    pdf = check_pdf(response, payload)
    verify_scope(get)
    actual = get(version_url(fid))
    verify_version(actual, fid, "Settlement PDF on demand v1; SHA256 " + digest)
    require(actual["id"] == v["id"], "Version changed after acceptance")
    bound = ensure_binding(get, call, fid, identity_read)
    verify_scope(get)
    require((verify_function(get, fid) == [BINDING]) == bound, "Direct access changed during acceptance")
    return {"functionId": fid, "invokerAccountId": SA, "versionId": v["id"], "tag": TAG,
            "bundleDigest": digest, "privateVerified": True, "syntheticPdfVerified": True,
            "invokerIdentityRead": identity_read, "directBindingVerified": bound,
            "manualBindingRequired": not bound, "connectionReady": bound,
            "billingVerified": False, "runtimeKeyVerified": False}, pdf

def main():
    approved(os.environ)
    root = Path(os.environ["RUNNER_TEMP"])
    bundle = (root / "settlement-pdf-input" / "settlement-pdf.zip").read_bytes()
    payload = json.loads((root / "settlement-pdf-input" / "settlement-fixture.json").read_text())
    # Validate everything possible before exchanging credentials.
    digest_bundle(bundle)
    checked_fixture(payload)
    iam = auth({**os.environ, "HM_PUBLIC_MEDIA_CONFIRMED": "true"})
    connection, pdf = provision(lambda url, data=None, **kw: request(url, iam, data, **kw), bundle, payload)
    (root / "settlement-cloud-fixture.pdf").write_bytes(pdf)
    (root / "settlement-pdf-connection.json").write_text(json.dumps(connection, sort_keys=True))
    print("SETTLEMENT_PDF_DEPLOYMENT=" + json.dumps(connection, sort_keys=True), flush=True)
    if connection["connectionReady"]:
        print("VERIFIED_SETTLEMENT_PDF_CONNECTION=" + json.dumps(connection, sort_keys=True), flush=True)
        print("Private dedicated function and exact direct invoker binding verified. Runtime key not yet tested.", flush=True)
    else:
        print("ACTION_REQUIRED: On the new function only, assign functions.functionInvoker to " + SA +
              ". Keep public access disabled. Do not assign folder or cloud roles. Then verify this same deployment.", flush=True)
    if os.environ.get("GITHUB_STEP_SUMMARY"):
        with open(os.environ["GITHUB_STEP_SUMMARY"], "a", encoding="utf-8") as summary:
            summary.write("## Settlement PDF deployment\n\n")
            summary.write("Private function ID: `" + connection["functionId"] + "`\n\n")
            summary.write("Synthetic PDF: verified. No actual partner data used.\n\n")
            if connection["connectionReady"]:
                summary.write("Exact direct invoker binding verified; runtime key has not yet been tested.\n")
            else:
                summary.write("**Action required:** In Yandex Cloud, assign `functions.functionInvoker` to `" + SA +
                              "` on this function only. Keep public access disabled. Then verify the same deployment.\n")

if __name__ == "__main__":
    try:
        main()
    except Exception as e:
        print("Settlement PDF deployment stopped: " + (str(e) if isinstance(e, TrialError) else type(e).__name__) +
              ". No public access or legacy resource changes. If a dedicated function exists, resume only this exact workflow.", file=sys.stderr)
        sys.exit(1)
