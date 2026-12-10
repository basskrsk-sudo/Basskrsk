"""Pin a single inspected synthetic session version for private calls.

The caller has already checked function identity and inherited access.
Never retag the public ingress or print the environment.
"""
import re
from urllib.parse import urlencode

ACCOUNT = "aje72hustortsrgjrk88"


def fail():
    raise SystemExit("Private session version/tag mismatch; no invocation")


def identity(fid, v):
    if not isinstance(v, dict) or not re.fullmatch(r"[a-z0-9]{20}", fid or ""):
        fail()
    if not isinstance(v.get("id"), str) or not re.fullmatch(r"[a-z0-9]{20}", v["id"]):
        fail()
    env = v.get("environment")
    if (v.get("functionId") != fid or v.get("status") != "ACTIVE"
        or not str(v.get("description", "")).startswith("Synthetic MAX club session ")
        or v.get("serviceAccountId") != ACCOUNT or v.get("entrypoint") != "index.handler"
        or v.get("secrets") or not isinstance(env, dict)
        or env.get("RESERVE_CLUB_SESSION_ONLY") != "1"
        or env.get("EMERGENCY_ENABLED") != "0"
        or env.get("EMERGENCY_EXPECT_TEST") != "1"
        or not re.fullmatch(r"[a-f0-9]{32}", env.get("RESERVE_CLUB_SESSION", ""))
        or not re.fullmatch(r"[0-9]{13}", env.get("RESERVE_CLUB_EXPIRES", ""))):
        fail()
    return v["id"]


def by_tag(yc, fid, tag, expected):
    v = yc("/versions:byTag?" + urlencode({"functionId": fid, "tag": tag}), label="Verify private version tag")
    if (identity(fid, v) != expected["id"] or tag not in v.get("tags", [])
        or v.get("environment") != expected.get("environment")
        or v.get("description") != expected.get("description")):
        fail()
    return v


def owners(yc, fid, tag):
    result = yc("/versions?" + urlencode({"functionId": fid, "pageSize": "100"}), label="Check private tag collision")
    if result.get("nextPageToken") or not isinstance(result.get("versions"), list):
        fail()
    found = []
    for v in result["versions"]:
        if not isinstance(v, dict) or not isinstance(v.get("tags", []), list):
            fail()
        if tag in v.get("tags", []):
            found.append(v.get("id"))
    return found


def pin_version(yc, wait, fid, expected):
    vid = identity(fid, expected)
    tag = "session-" + vid
    # The current stable tag must still refer to the inspected version.
    by_tag(yc, fid, "club-session", expected)
    found = owners(yc, fid, tag)
    if found and found != [vid]:
        fail()
    if not found:
        wait(yc("/versions/" + vid + ":setTag", {"tag": tag}, label="Pin exact synthetic session version"))
    by_tag(yc, fid, tag, expected)
    print("Exact private session version tag verified")
    return tag


def release_version(yc, wait, fid, expected):
    vid = identity(fid, expected)
    tag = "session-" + vid
    found = owners(yc, fid, tag)
    if not found:
        return
    if found != [vid]:
        fail()
    by_tag(yc, fid, tag, expected)
    wait(yc("/versions/" + vid + ":removeTag", {"tag": tag}, label="Release cleaned synthetic session tag"))
    if owners(yc, fid, tag):
        fail()
    print("Cleaned session version tag released")
