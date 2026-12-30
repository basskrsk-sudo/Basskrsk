"""Narrow MCP client for the existing EMPTY static site 747 only.
No paid tools, REST, DNS, production requests, automatic retries or secrets in logs.
"""
import base64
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

def make_archive():
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w", compression=zipfile.ZIP_DEFLATED) as z:
        for name in FILES:
            data = (ROOT / name).read_bytes()
            need(0 < len(data) <= 32 * 1024, "probe_asset_size")
            info = zipfile.ZipInfo(name, date_time=(2026, 12, 30, 0, 0, 0))
            info.compress_type = zipfile.ZIP_DEFLATED
            z.writestr(info, data)
    need(len(buf.getvalue()) <= 64 * 1024, "probe_archive_size")
    return buf.getvalue()

def public_probe():
    tests = [("root", "/", MARKER), ("legacy", "/?ref=TEST&product=TEST", MARKER),
             ("path", "/p/TEST/TEST", MARKER), ("return", "/p/TEST/TEST?payment_return=TEST", MARKER),
             ("js", "/probe.js", (ROOT / "probe.js").read_bytes()),
             ("css", "/probe.css", (ROOT / "probe.css").read_bytes())]
    outcomes = {}
    for name, path, expected in tests:
        c = http.client.HTTPSConnection(HOST, timeout=8, context=ssl.create_default_context())
        try:
            c.request("GET", path, headers={"Cache-Control": "no-cache", "Accept-Encoding": "identity", "User-Agent": "HM-static-probe/1"})
            r = c.getresponse()
            body = r.read(128 * 1024 + 1)
            asset = name in ("js", "css")
            ok = r.status == 200 and not r.getheader("Location") and len(body) <= 128 * 1024 and (body == expected if asset else expected in body)
            outcomes[name] = ok
            log(stage="public_probe", probe=name, http=r.status, tls=True, expected_content=ok)
        except (OSError, http.client.HTTPException):
            outcomes[name] = False
            log(stage="public_probe", probe=name, tls=False, expected_content=False)
        finally:
            c.close()
    return outcomes

def publish_guard(site, domains, confirmation, operator_confirmed):
    exact_site(site)
    need(confirmation == "PUBLISH_EMPTY_747_FREE_SITE", "publish_confirmation")
    # Full replacement, only the empty site and no attached external names.
    need(site["published"] is False and site["disk_bytes"] <= 64, "site_not_empty")
    need(domains is not False, "unexpected_attached_domain")
    need(domains is True or operator_confirmed is True, "confirm_no_custom_domains")

def main():
    mode = os.environ.get("HM_HOST67_ACTION", "inspect")
    need(mode in ("inspect", "publish"), "action")
    client = MCP(os.environ.get("HM_HOST67_MCP_TOKEN", ""))
    schemas = client.initialize()
    site, domains = get_verified(client, schemas)
    if mode == "inspect":
        # No writes on merge, even if a token is present.
        log(stage="inspection_complete", read_only=True, publish_calls=0)
        if site["published"]:
            outcomes = public_probe()
            need(all(outcomes.values()), "public_acceptance_incomplete")
        return
    publish_guard(site, domains, os.environ.get("HM_HOST67_CONFIRMATION"), os.environ.get("HM_HOST67_NO_CUSTOM_DOMAINS") == "true")
    archive = make_archive()
    args = tool_args(schemas["publish_site"], "publish_site", archive)
    log(stage="publish_start", site_id=SITE_ID, static_files=len(FILES), archive_bytes=len(archive))
    # Exactly one call. An ambiguous timeout is never automatically replayed.
    try:
        result = exact_site(site_record(client.call("publish_site", args)))
        need(result["published"] is True, "publish_not_confirmed")
    except Exception:
        log(stage="publish_result_unknown", verify_before_retry=True)
        raise Guard("publish_verify_manually") from None
    log(stage="publish_confirmed", published=True, spa=result["spa"])
    outcome = public_probe()
    need(all(outcome.values()), "public_acceptance_incomplete")
    log(stage="complete", published=True, public_checks=len(outcome), payments_created=0, dns_changed=False)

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
