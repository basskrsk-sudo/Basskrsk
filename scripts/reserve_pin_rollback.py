"""Pin only the explicitly approved active emergency checkout version.

No version upload, DNS update, payment calls, secret output, or IAM changes.
"""
import re
from urllib.parse import urlencode

FOLDER = "b1ga2ubagm7oghmjb5i1"
FUNCTION = "hvostmarket-emergency-payment"
VERSION = "d4eks8sev1pe170kce99"
TAG = "rollback-before-qr-fix"


def pin_rollback(yc, wait, matches, folder):
    if folder != FOLDER or len(matches) != 1:
        raise SystemExit("Expected exactly one reserve function in the approved folder")
    f = matches[0]
    fid = f.get("id", "")
    if f.get("name") != FUNCTION or f.get("folderId") != FOLDER or not re.fullmatch(r"[a-z0-9]{20}", fid):
        raise SystemExit("Reserve function identity mismatch")

    def get_by_tag(tag):
        result = yc("/versions:byTag?" + urlencode({"functionId": fid, "tag": tag}), label="Read version tag")
        if result.get("functionId") != fid or result.get("id") != VERSION or result.get("status") != "ACTIVE" or tag not in result.get("tags", []):
            raise SystemExit("Version/tag mismatch; inspect console before continuing")
        # Never log the full version metadata or environment.
        return result

    # Refuse to pin a different or already replaced deployment.
    get_by_tag("$latest")

    # Guard against replacing an existing rollback tag on any version.
    page = ""
    seen = set()
    owners = []
    while True:
        params = {"functionId": fid, "pageSize": "100"}
        if page:
            params["pageToken"] = page
        result = yc("/versions?" + urlencode(params), label="List versions for tag collision")
        for version in result.get("versions", []):
            if TAG in version.get("tags", []):
                owners.append(version.get("id"))
        page = result.get("nextPageToken", "")
        if not page:
            break
        if page in seen or len(seen) >= 100:
            raise SystemExit("Unexpected pagination; no tag changed")
        seen.add(page)
    if owners and owners != [VERSION]:
        raise SystemExit("Rollback tag already belongs to another version")
    if not owners:
        # Recheck current deployment immediately before the single mutation.
        get_by_tag("$latest")
        wait(yc("/versions/" + VERSION + ":setTag", {"tag": TAG}, label="Pin approved rollback version"))
    get_by_tag(TAG)
    get_by_tag("$latest")
    print("Rollback confirmed:", VERSION, TAG)
    print("Current $latest unchanged. No code, DNS, payment or IAM changes.")
