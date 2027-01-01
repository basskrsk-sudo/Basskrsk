"""Isolated DNS failover rehearsal, never apply or publish DNS.
Existing scoped token is read/preview only. No runtime, HTTP, or Yandex requests.
"""
import importlib.util
import json
import hmac
import os
from pathlib import Path
import re
import sys

def load(name, file):
    spec = importlib.util.spec_from_file_location(name, Path(__file__).with_name(file))
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module

trial = load("root_trial_for_rehearsal", "host67-root-ssl-trial.py")
d, pub = trial.d, trial.pub
LABEL = "dns-failover-test"
HOST = LABEL + "." + d.DOMAIN
# TEST-NET-1: synthetic DNS targets, never connect to these addresses.
MAIN, RESERVE = "192.0.2.1", "192.0.2.2"
TTL = 300
STEPS = {"prepare": (None, MAIN), "enter": (MAIN, RESERVE),
         "restore": (RESERVE, MAIN), "cleanup": (MAIN, None)}
need = d.p.need

def test_record(ip):
    return {"name": LABEL, "type": "A", "ttl": TTL, "value": ip}

def shape_matches(row, ip):
    return (isinstance(row, dict) and set(row) <= {"id", "name", "type", "ttl", "value"}
            and d.owner(row.get("name")) == HOST and row.get("type") == "A"
            and type(row.get("ttl")) is int and row["ttl"] == TTL and row.get("value") == ip)

def plan(rows, revision, token, phase):
    need(phase in STEPS, "rehearsal_phase")
    need(type(revision) is int and revision >= 0, "rehearsal_revision")
    before, after = STEPS[phase]
    d.summarize(rows, revision)  # checks row types and unique IDs across the entire zone
    original, test = [], []
    for row in rows:
        name = d.owner(row["name"])
        need(not name.startswith("*."), "rehearsal_wildcard")
        need(not name.endswith("." + HOST), "rehearsal_descendant")
        (test if name == HOST else original).append(row)
    # Reuse the established keyed baseline of ALL seven production records,
    # including the apex. A record-count match alone is insufficient.
    trial.snapshot(original, revision, token, "before")
    need(len(test) == (0 if before is None else 1), "rehearsal_test_count")
    if test:
        need(shape_matches(test[0], before), "rehearsal_test_shape")
    args = {"zone": d.DOMAIN, "revision": revision,
            "remove_ids": [d.record_id(test[0])] if test else [],
            "add": [test_record(after)] if after is not None else []}
    return args, test

def check_public(before, lookup=pub.dig):
    if not trial.public_check(d.KNOWN_MAIN, lookup)["public_confirmed"]:
        return False
    for ns in (*pub.NS, None):
        for kind in (*trial.ADDRESSING, "NS"):
            a = lookup(HOST, kind, ns)
            wanted = [before] if kind == "A" and before is not None else []
            # An absent test name legitimately returns authoritative NXDOMAIN.
            if (not wanted and before is None and a.get("status") == "NXDOMAIN"
                and not a.get("rows") and (ns is None or a.get("aa") is True)):
                continue
            if (a.get("ok") is not True or (ns is not None and a.get("aa") is not True)
                or pub.values(a, kind) != wanted or len(a.get("rows", [])) != len(wanted)):
                return False
            if wanted and ns is not None and a["rows"][0]["ttl"] != TTL:
                return False
    return True

class RehearsalMCP(d.DNSMCP):
    def preview(self, rows, revision, token, phase):
        # Do not expose a generic callable accepting arbitrary zone changes.
        args, _ = plan(rows, revision, token, phase)
        need(self.schemas is not None, "rehearsal_not_initialized")
        schema = self.schemas["preview_dns_changes"]
        props = schema.get("properties", {})
        required = schema.get("required", [])
        need(isinstance(required, list) and set(required) <= set(args) <= set(props),
             "rehearsal_schema")
        need(all(isinstance(props[k], dict) and props[k].get("type") == t
                 for k, t in (("zone", "string"), ("revision", "integer"),
                              ("remove_ids", "array"), ("add", "array"))),
             "rehearsal_schema_types")
        return self._invoke("preview_dns_changes", args)

def verify_diff(result, args, test, phase):
    need(isinstance(result, dict), "rehearsal_diff_object")
    need(d.fqdn(result.get("zone")) == d.DOMAIN
         and type(result.get("revision")) is int and result["revision"] == args["revision"]
         and type(result.get("publication_revision")) is int
         and result["publication_revision"] == args["revision"],
         "rehearsal_diff_revision")
    need(isinstance(result.get("preview_id"), str) and bool(result["preview_id"]),
         "rehearsal_preview_id")
    for field in ("routes", "routes_before", "routes_after", "warnings"):
        if field in result:
            need(result[field] == [], "rehearsal_unexpected_route_or_warning")
    added, removed = result.get("added"), result.get("removed")
    need(isinstance(added, list) and len(added) == len(args["add"])
         and isinstance(removed, list) and len(removed) == len(test),
         "rehearsal_diff_count")
    if added:
        need(shape_matches(added[0], STEPS[phase][1]), "rehearsal_added_diff")
    if removed:
        r = removed[0]
        if isinstance(r, dict):
            need(shape_matches(r, STEPS[phase][0]) and d.record_id(r) == args["remove_ids"][0],
                 "rehearsal_removed_diff")
        else:
            need(isinstance(r, str) and r == args["remove_ids"][0],
                 "rehearsal_removed_id")
    # No preview ID or raw provider response leaves this function.
    return True

def inspect(client, token, phase, lookup=pub.dig):
    client.initialize()
    rows, rev, _ = d.read_zone(client)
    args, test = plan(rows, rev, token, phase)
    before, after = STEPS[phase]
    need(check_public(before, lookup), "rehearsal_public_dns")
    try:
        result = client.preview(rows, rev, token, phase)
        need(verify_diff(result, args, test, phase), "rehearsal_diff")
    finally:
        new_rows, new_rev, _ = d.read_zone(client)
        need(new_rev == rev and sorted(new_rows, key=d.record_id) == sorted(rows, key=d.record_id),
             "rehearsal_zone_changed")
    return {"phase": phase, "test_host": HOST, "from": before, "to": after,
            "ttl": TTL, "revision": rev, "preview_diff_verified": True,
            "zone_unchanged": True, "production_records_preserved": 7,
            "dns_writes": 0, "yandex_requests": 0, "apply_allowed": False,
            "activation_allowed": False}

def main():
    token = os.environ.get("HM_HOST67_DNS_READ_TOKEN", "")
    phase = os.environ.get("HM_DNS_REHEARSAL_PHASE", "prepare")
    need(bool(token), "missing_read_only_token")
    result = inspect(RehearsalMCP(token), token, phase)
    print("HOST67 ISOLATED PREVIEW: " + json.dumps(result), flush=True)

if __name__ == "__main__":
    try:
        main()
    except d.p.Guard as exc:
        code = str(exc)
        print("HOST67 ISOLATED PREVIEW STOP: " +
              (code if re.fullmatch(r"[a-z_]{1,80}", code) else "guard"), flush=True)
        sys.exit(1)
    except Exception:
        print("HOST67 ISOLATED PREVIEW STOP: unexpected_response_or_transport", flush=True)
        sys.exit(1)
