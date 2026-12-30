"""Narrow MCP client for existing static test site 747, known versions only.
No paid tools, REST, DNS, production requests, automatic retries or secrets in logs.
"""
import base64
import hashlib
import http.client
import io
import json
import os
from pathlib import Path
import re
import ssl
import sys
import zipfile

SITE_ID = 747
HOST = "hvostmarket-edge.host67.net"
URL = "https://" + HOST
MCP_HOST = "app.host67.com"
TOOLS = {"list_sites", "get_site", "publish_site"}
MARKER = b"hm-host67-free-probe-v1"
FILES = ("index.html", "probe.css", "probe.js")
ROOT = Path(__file__).resolve().parents[1] / "edge/host67-free-probe"
MAX_REPLY = 1024 * 1024
ROUTER_ROOT = ROOT.parent / "host67-router"
PROFILES = {
    "probe": (ROOT, FILES, MARKER),
    "router": (ROUTER_ROOT, ("index.html", "router.css", "router.js"), b"hm-host67-router-v2"),
    "incident": (ROOT.parent / "host67-dns-incident", ("index.html", "incident.css", "incident.js"), b"hm-dns-incident-candidate-v1"),
}

class Guard(Exception):
    pass

def need(ok, code):
    if not ok:
        raise Guard(code)

def log(**fields):
    # Call only with fixed field names/values or validated scalar status.
    print("HOST67: " + json.dumps(fields, ensure_ascii=False), flush=True)

def parse_rpc(raw, content_type, request_id):
    if "text/event-stream" in content_type.lower():
        events = []
        # Streamable HTTP SSE: inspect only JSON data frames.
        for frame in raw.decode("utf-8").replace("\r\n", "\n").split("\n\n"):
            data = "\n".join(line[5:].lstrip(" ") for line in frame.split("\n") if line.startswith("data:"))
            if data:
                item = json.loads(data)
                if isinstance(item, dict) and item.get("id") == request_id:
                    events.append(item)
        need(len(events) == 1, "rpc_sse_reply")
        obj = events[0]
    else:
        need("application/json" in content_type.lower(), "rpc_content_type")
        obj = json.loads(raw)
    need(isinstance(obj, dict) and obj.get("jsonrpc") == "2.0" and obj.get("id") == request_id, "rpc_envelope")
    need("error" not in obj and isinstance(obj.get("result"), dict), "rpc_error")
    return obj["result"]

class MCP:
    def __init__(self, token):
        need(isinstance(token, str) and token.startswith("h67") and 16 <= len(token) <= 512 and token.isascii() and not any(c.isspace() for c in token), "missing_or_invalid_secret")
        self.token = token
        self.session = None
        self.protocol = "2025-03-26"
        self.seq = 0

    def request(self, method, params, notification=False):
        self.seq += 1
        message = {"jsonrpc": "2.0", "method": method, "params": params}
        if not notification:
            message["id"] = self.seq
        headers = {"Authorization": "Bearer " + self.token, "Content-Type": "application/json",
                   "Accept": "application/json, text/event-stream", "MCP-Protocol-Version": self.protocol}
        if self.session:
            headers["Mcp-Session-Id"] = self.session
        conn = http.client.HTTPSConnection(MCP_HOST, timeout=30, context=ssl.create_default_context())
        try:
            conn.request("POST", "/mcp", body=json.dumps(message, separators=(",", ":")).encode(), headers=headers)
            r = conn.getresponse()
            # Never follow redirects, forward the token elsewhere, or log body/header contents.
            log(stage=method, http=r.status)
            if notification:
                need(r.status in (200, 202, 204), "rpc_notification")
                return {}
            need(r.status == 200, "rpc_http")
            sid = r.getheader("Mcp-Session-Id")
            if sid:
                need(len(sid) <= 256 and sid.isascii() and not any(ord(c) < 33 or ord(c) > 126 for c in sid), "rpc_session")
                if self.session:
                    need(self.session == sid, "rpc_session_changed")
                self.session = sid
            content_type = r.getheader("Content-Type", "")
            if "text/event-stream" in content_type.lower():
                # Stop after the matching response; a server can keep an SSE stream open.
                lines = []
                size = 0
                while size <= MAX_REPLY:
                    line = r.readline(MAX_REPLY + 1)
                    if not line:
                        break
                    size += len(line)
                    need(size <= MAX_REPLY, "rpc_reply_size")
                    lines.append(line)
                    if line in (b"\n", b"\r\n"):
                        try:
                            return parse_rpc(b"".join(lines), content_type, self.seq)
                        except Guard as exc:
                            if str(exc) != "rpc_sse_reply":
                                raise
                raw = b"".join(lines)
            else:
                raw = r.read(MAX_REPLY + 1)
            need(len(raw) <= MAX_REPLY, "rpc_reply_size")
            return parse_rpc(raw, content_type, self.seq)
        finally:
            conn.close()

    def initialize(self):
        r = self.request("initialize", {"protocolVersion": self.protocol, "capabilities": {},
                         "clientInfo": {"name": "hvostmarket-static-probe", "version": "1.0"}})
        version = r.get("protocolVersion")
        need(version in ("2024-11-05", "2025-03-26", "2025-06-18", "2025-11-25"), "rpc_protocol")
        self.protocol = version
        self.request("notifications/initialized", {}, notification=True)
        result = self.request("tools/list", {})
        listed = result.get("tools")
        need(isinstance(listed, list) and not result.get("nextCursor") and all(isinstance(t, dict) for t in listed), "tools_list")
        names = {t.get("name") for t in listed}
        log(stage="tool_scope", required_present=TOOLS <= names, extra_tools=len(names - TOOLS))
        need(names == TOOLS and len(listed) == len(TOOLS), "token_scope_not_exact")
        return {t["name"]: t.get("inputSchema") for t in listed}

    def call(self, name, args):
        need(name in TOOLS, "tool_not_allowed")
        result = self.request("tools/call", {"name": name, "arguments": args})
        need(result.get("isError") is not True, "tool_error")
        if isinstance(result.get("structuredContent"), dict):
            return result["structuredContent"]
        content = result.get("content")
        need(isinstance(content, list) and len(content) == 1 and isinstance(content[0], dict) and content[0].get("type") == "text", "tool_result_format")
        return json.loads(content[0]["text"])

def tool_args(schema, operation, archive=None):
    need(isinstance(schema, dict) and schema.get("type") == "object", "input_schema")
    props = schema.get("properties", {})
    required = schema.get("required", [])
    need(isinstance(props, dict) and isinstance(required, list), "input_schema_properties")
    args = {}
    if operation != "list_sites":
        ids = [k for k in ("site_id", "id") if k in props]
        need(len(ids) == 1 and isinstance(props[ids[0]], dict) and props[ids[0]].get("type") in ("integer", "number"), "site_id_schema")
        args[ids[0]] = SITE_ID
    if operation == "publish_site":
        need(isinstance(props.get("zip_base64"), dict) and props["zip_base64"].get("type") == "string" and isinstance(archive, bytes), "publish_zip_schema")
        args["zip_base64"] = base64.b64encode(archive).decode("ascii")
    need(set(required) <= set(args) <= set(props), "unknown_required_argument")
    return args

def site_record(value):
    need(isinstance(value, dict), "site_object")
    return value.get("site", value)

def exact_site(record):
    need(isinstance(record, dict) and type(record.get("id")) is int and record["id"] == SITE_ID and record.get("url") in (URL, URL + "/"), "site_identity")
    need(record.get("region") in ("ru", "ru-1", "RU-1", "ru1") and record.get("blocked") is False, "site_region_or_blocked")
    need(type(record.get("published")) is bool and type(record.get("spa")) is bool and type(record.get("disk_bytes")) is int and 0 <= record["disk_bytes"] <= 500 * 1024 * 1024, "site_metadata")
    return record

def domains_state(site):
    if "domains" not in site:
        return None
    d = site["domains"]
    if isinstance(d, dict):
        d = d.get("domains")
    if not isinstance(d, list):
        return False
    hosts = [v if isinstance(v, str) else v.get("hostname") if isinstance(v, dict) else None for v in d]
    return all(v == HOST for v in hosts)

def get_verified(client, schemas):
    listing = client.call("list_sites", tool_args(schemas["list_sites"], "list_sites"))
    need(isinstance(listing, dict) and isinstance(listing.get("sites"), list), "site_list")
    sites = listing["sites"]
    matches = [s for s in sites if isinstance(s, dict) and (s.get("id") == SITE_ID or s.get("url") in (URL, URL + "/"))]
    need(len(matches) == 1, "site_list_match")
    a = exact_site(matches[0])
    b = exact_site(site_record(client.call("get_site", tool_args(schemas["get_site"], "get_site"))))
    for k in ("id", "published", "spa", "disk_bytes"):
        need(a[k] == b[k], "site_changed_during_preflight")
    states = [domains_state(s) for s in (a, b)]
    domains = False if False in states else True if True in states else None
    need(domains is not False, "unexpected_attached_domain")
    log(stage="site_preflight", site_id=SITE_ID, target_verified=True,
        published=b["published"], spa=b["spa"], disk_bytes=b["disk_bytes"],
        domain_list_available=domains is not None, only_test_domain=domains)
    return b, domains

def profile_files(profile):
    need(profile in PROFILES, "profile")
    root, names, _ = PROFILES[profile]
    files = {name: (root / name).read_bytes() for name in names}
    if profile == "incident":
        # No publication to the existing test site may arm the root router.
        need(files["incident.js"].count(b"const ROOT_INCIDENT_ARMED=false;") == 1, "incident_not_disarmed")
        need(b"script-src 'self'" in files["index.html"] and b"connect-src 'none'" in files["index.html"]
             and b"form-action 'none'" in files["index.html"] and b"default-src 'none'" in files["index.html"], "incident_csp")
    return files

def make_archive(profile="probe"):
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w", compression=zipfile.ZIP_DEFLATED) as z:
        for name, data in profile_files(profile).items():
            need(0 < len(data) <= 32 * 1024, "probe_asset_size")
            info = zipfile.ZipInfo(name, date_time=(2026, 12, 30, 0, 0, 0))
            info.compress_type = zipfile.ZIP_DEFLATED
            z.writestr(info, data)
    need(len(buf.getvalue()) <= 64 * 1024, "probe_archive_size")
    return buf.getvalue()

def read_public(path):
    c = http.client.HTTPSConnection(HOST, timeout=8, context=ssl.create_default_context())
    try:
        c.request("GET", path, headers={"Cache-Control": "no-cache", "Accept-Encoding": "identity", "User-Agent": "HM-static-probe/2"})
        r = c.getresponse()
        body = r.read(128 * 1024 + 1)
        return r.status, bool(r.getheader("Location")), body, True
    except (OSError, http.client.HTTPException):
        return None, False, b"", False
    finally:
        c.close()

# Observed on the fixed synthetic public test site in run 52684347085.
# This is the exact 662-byte insertion following the '<' of </body>,
# including the next '<'. It contains the provider's analytics pixel
# and attribution badge. Recognize it for identity checks ONLY. Never
# execute, upload, remove it from the page, or weaken the source CSP.
HOST67_INSERTION_BYTES = 662
HOST67_INSERTION_SHA256 = "e4a12d130250f27ef4e89108fc6b472bda5459104cefb501c5fb724aa275523e"

def html_match_kind(body, expected):
    def normalize(data):
        data = data.replace(b"\r\n", b"\n")
        return data[:-1] if data.endswith(b"\n") else data
    b, e = normalize(body), normalize(expected)
    if body == expected:
        return "exact"
    if b == e:
        return "newlines"
    # Allow only the hash-pinned insertion at the exact end-of-body slot.
    # No marker-only acceptance, HTML parsing or arbitrary script removal.
    # Never authorize a write if any other original byte changed.
    close = e.rfind(b"</body>")
    if close < 0 or e.count(b"</body>") != 1 or len(b) != len(e) + HOST67_INSERTION_BYTES:
        return "mismatch"
    i = close + 1
    end = i + HOST67_INSERTION_BYTES
    if b[:i] != e[:i] or b[end:] != e[i:]:
        return "mismatch"
    if hashlib.sha256(b[i:end]).hexdigest() != HOST67_INSERTION_SHA256:
        return "mismatch"
    return "known_provider_insertion"

def html_identity(body, expected):
    return html_match_kind(body, expected) != "mismatch"

def html_diagnostic(body, expected, profile):
    # Never print HTML or customer data. Hashes of the publicly served static
    # test page, sizes and counts are sufficient to diagnose a mismatch.
    log(stage="html_identity", profile=profile, received_bytes=len(body),
        expected_bytes=len(expected), received_sha256=hashlib.sha256(body).hexdigest(),
        expected_sha256=hashlib.sha256(expected).hexdigest(),
        received_crlf=body.count(b"\r\n"), expected_crlf=expected.count(b"\r\n"),
        received_final_lf=body.endswith(b"\n"), expected_final_lf=expected.endswith(b"\n"),
        exact=body==expected, identity_kind=html_match_kind(body, expected))

def public_probe(profile="probe", strict_html=False):
    files = profile_files(profile)
    root, names, marker = PROFILES[profile]
    checks = [("root", "/", "index.html"), ("legacy", "/?ref=TEST&product=TEST", "index.html"),
              ("path", "/p/TEST/TEST", "index.html"), ("return", "/p/TEST/TEST?payment_return=TEST", "index.html")]
    checks += [(name.split(".")[-1], "/" + name, name) for name in names if name != "index.html"]
    outcomes = {}
    for name, path, asset in checks:
        status, redirect, body, tls = read_public(path)
        exact = strict_html or asset != "index.html"
        matched = (html_identity(body, files[asset]) if asset == "index.html" else body == files[asset]) if exact else marker in body
        ok = tls and status == 200 and not redirect and len(body) <= 128 * 1024 and matched
        if asset == "index.html" and exact and body != files[asset]:
            html_diagnostic(body, files[asset], profile)
        outcomes[name] = ok
        log(stage="public_probe", profile=profile, probe=name, http=status, tls=tls, expected_content=ok)
    return outcomes

def detect_profile():
    status, redirect, body, tls = read_public("/")
    need(tls and status == 200 and not redirect, "published_root_unavailable")
    matches = []
    for name in PROFILES:
        expected = profile_files(name)["index.html"]
        html_diagnostic(body, expected, name)
        if html_identity(body, expected):
            matches.append(name)
    if not matches:
        # Distinguish a changed / response from the actual index file. The
        # latter is diagnostic only and never authorizes a write by itself.
        s, r, index, t = read_public("/index.html")
        log(stage="explicit_index", http=s, tls=t, redirect=r)
        if t and s == 200 and not r:
            for name in PROFILES:
                html_diagnostic(index, profile_files(name)["index.html"], name)
        # Assets can reveal whether the known static bundle is present even
        # if the provider alters the HTML response. This is diagnostic only.
        for name in PROFILES:
            public_probe(name, strict_html=True)
    need(len(matches) == 1, "unknown_public_version")
    return matches[0]

UPDATE_ACTIONS = {
    "upgrade_router": ("probe", "router", "UPDATE_TEST_ROUTER_747"),
    "rollback_probe": ("router", "probe", "RESTORE_TEST_PROBE_747"),
    "stage_incident": ("router", "incident", "STAGE_INCIDENT_747"),
    "rollback_incident": ("incident", "router", "RESTORE_TEST_ROUTER_747"),
}

def update_guard(site, domains, confirmation, operator_confirmed, old_profile, new_profile=None):
    exact_site(site)
    # The confirmation binds BOTH versions, not just the existing version.
    allowed = [x for x in UPDATE_ACTIONS.values() if x[0] == old_profile and
               (new_profile is None or x[1] == new_profile)]
    need(any(confirmation == x[2] for x in allowed), "update_confirmation")
    need(site["published"] is True and site["spa"] is True, "update_requires_published_spa")
    need(domains is not False, "unexpected_attached_domain")
    need(domains is True or operator_confirmed is True, "confirm_no_custom_domains")
    size = sum(map(len, profile_files(old_profile).values()))
    # The provider reports byte count, not a complete file listing. Never
    # overwrite an unknown larger site. Permit only the tiny SPA marker.
    need(size <= site["disk_bytes"] <= size + 64, "unknown_disk_contents")

def verify_unchanged(client, schemas, before, domains, operator_confirmed):
    after = exact_site(site_record(client.call("get_site", tool_args(schemas["get_site"], "get_site"))))
    for k in ("id", "url", "region", "blocked", "published", "spa", "disk_bytes"):
        need(before[k] == after[k], "site_changed_before_publish")
    state = domains_state(after)
    need(state is not False and (state is True or domains is True or operator_confirmed is True), "unexpected_attached_domain")

def publish_guard(site, domains, confirmation, operator_confirmed):
    exact_site(site)
    need(confirmation == "PUBLISH_EMPTY_747_FREE_SITE", "publish_confirmation")
    # Full replacement, only the empty site and no attached external names.
    need(site["published"] is False and site["disk_bytes"] <= 64, "site_not_empty")
    need(domains is not False, "unexpected_attached_domain")
    need(domains is True or operator_confirmed is True, "confirm_no_custom_domains")

def main():
    mode = os.environ.get("HM_HOST67_ACTION", "inspect")
    need(mode in ("inspect", "publish", *UPDATE_ACTIONS), "action")
    client = MCP(os.environ.get("HM_HOST67_MCP_TOKEN", ""))
    schemas = client.initialize()
    site, domains = get_verified(client, schemas)
    if mode == "inspect":
        log(stage="inspection_complete", read_only=True, publish_calls=0)
        if site["published"]:
            profile = detect_profile()
            log(stage="public_version", profile=profile, live_gateway_enabled=False)
            need(all(public_probe(profile, strict_html=True).values()), "public_acceptance_incomplete")
        return
    confirmation = os.environ.get("HM_HOST67_CONFIRMATION")
    operator_confirmed = os.environ.get("HM_HOST67_NO_CUSTOM_DOMAINS") == "true"
    new_profile = "probe"
    if mode == "publish":
        publish_guard(site, domains, confirmation, operator_confirmed)
    else:
        old_profile, new_profile, _ = UPDATE_ACTIONS[mode]
        update_guard(site, domains, confirmation, operator_confirmed, old_profile, new_profile)
        need(detect_profile() == old_profile, "unexpected_predecessor")
        need(all(public_probe(old_profile, strict_html=True).values()), "predecessor_content_mismatch")
        log(stage="predecessor_verified", profile=old_profile, exact_content=True)
    verify_unchanged(client, schemas, site, domains, operator_confirmed)
    archive = make_archive(new_profile)
    args = tool_args(schemas["publish_site"], "publish_site", archive)
    log(stage="publish_start", site_id=SITE_ID, profile=new_profile, static_files=len(profile_files(new_profile)), archive_bytes=len(archive))
    # Exactly one write. Never replay a timeout; rollback is a separate
    # manually confirmed action from the exact known successor.
    try:
        result = exact_site(site_record(client.call("publish_site", args)))
        need(result["published"] is True and result["spa"] is True, "publish_not_confirmed")
    except Exception:
        log(stage="publish_result_unknown", verify_before_retry=True)
        raise Guard("publish_verify_manually") from None
    log(stage="publish_confirmed", published=True, spa=result["spa"], profile=new_profile)
    outcome = public_probe(new_profile, strict_html=True)
    need(all(outcome.values()), "public_acceptance_incomplete")
    log(stage="complete", published=True, profile=new_profile, public_checks=len(outcome),
        live_gateway_enabled=False, yandex_requests=0, payments_created=0, dns_changed=False)

if __name__ == "__main__":
    try:
        main()
    except Guard as exc:
        # Only locally authored fixed guard identifiers; never raw remote error.
        code = str(exc)
        print("HOST67 STOP: " + (code if re.fullmatch(r"[a-z_]{1,80}", code) else "guard"), flush=True)
        sys.exit(1)
    except Exception as exc:
        print("HOST67 STOP: " + ("transport" if isinstance(exc, (OSError, http.client.HTTPException)) else "unexpected_response"), flush=True)
        sys.exit(1)
