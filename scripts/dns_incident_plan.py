"""Pure Host67 revision-guarded DNS preview planning; no networking or writes.
An armed planner is not authorization to apply a live DNS change.
"""
from ipaddress import IPv4Address
import re
DOMAIN = "xn--80adktilqfjfx.xn--p1ai"
ORIGIN = "tajga-basskrsk.msk1.amvera.tech"
BASE_GATES = ("scoped_api_access", "write_contract_verified", "zone_backup_verified",
              "zero_cost_verified", "independent_controller", "direct_origin_tls_verified")
ENTRY_GATES = ("reserve_root_tls_verified", "reserve_checkout_ready",
               "callback_handling_verified", "incident_bundle_verified",
               "ttl_target_verified", "no_false_webhook_ack")

def hold(reason):
    return {"decision":"hold","reason":reason,"writes_performed":0}

def ok_ip(s):
    try:
        return isinstance(s,str) and str(IPv4Address(s))==s
    except (ValueError,TypeError):
        return False

def samples_ok(samples, now, n, state, need_reserve):
    if not isinstance(samples,list) or len(samples)<n or type(now) is not int:
        return False
    last=samples[-n:]
    for s in last:
        if not isinstance(s,dict) or s.get("origin")!=ORIGIN or s.get("main")!=state or type(s.get("at")) is not int:
            return False
        if not 0<=now-s["at"]<=900:
            return False
        if need_reserve and s.get("reserve_ready") is not True:
            return False
    if not 0<=now-last[-1]["at"]<=120:
        return False
    return all(60<=b["at"]-a["at"]<=360 for a,b in zip(last,last[1:]))

def plan(*, main_ip, reserve_ip, root_a, root_extra, authorities_agree, ttl,
         gates, samples, now, auto_enabled=False, revision=None,
         publication_revision=None, record_id=None, zone_state=None,
         routing_absent=False):
    if auto_enabled is not True:
        return hold("not_armed")
    if not ok_ip(main_ip) or not ok_ip(reserve_ip) or main_ip==reserve_ip:
        return hold("unknown_endpoints")
    if authorities_agree is not True or root_extra!=[] or root_a not in ([main_ip],[reserve_ip]):
        return hold("dns_ambiguous")
    if not isinstance(gates,dict) or any(gates.get(k) is not True for k in BASE_GATES):
        return hold("base_gate")
    # Never use the obsolete REG.RU add/remove sequence. The currently
    # delegated Host67 zone must be active, published and unchanged.
    valid_record_id=(type(record_id) is int and record_id>0 or
                     isinstance(record_id,str) and re.fullmatch(r"[A-Za-z0-9_-]{1,128}",record_id))
    if (zone_state!="active" or type(revision) is not int or revision<0
        or type(publication_revision) is not int or publication_revision!=revision
        or not valid_record_id or routing_absent is not True
        or type(ttl) is not int or not 1<=ttl<=86400):
        return hold("host67_revision_or_record_unverified")
    current_main=root_a==[main_ip]
    if current_main:
        if any(gates.get(k) is not True for k in ENTRY_GATES) or type(ttl) is not int or not 1<=ttl<=300:
            return hold("entry_gate")
        if not samples_ok(samples,now,2,"down",True):
            return hold("down_not_confirmed")
        source,target,action=main_ip,reserve_ip,"enter_reserve"
    else:
        # Restore even if the reserve fails or its TLS expires. Do not rely
        # on the currently switched root health endpoint for recovery.
        if not samples_ok(samples,now,3,"healthy",False):
            return hold("recovery_not_confirmed")
        source,target,action=reserve_ip,main_ip,"restore_main"
    return {
        "decision":action,"domain":DOMAIN,"subdomain":"@",
        "expected_before":[source],"expected_after":[target],
        "provider":"host67",
        "preview_tool":"preview_dns_changes",
        "preview_arguments":{"zone":DOMAIN,"revision":revision,"remove_ids":[record_id],
                             "add":[{"name":"@","type":"A","ttl":ttl,"value":target}]},
        "requires_operator_approval":True,"apply_allowed":False,"writes_performed":0,
        "warning":"Preview only. Remove exact old A and add exact new A in the same revision-guarded request; never touch other records. Obtain explicit approval of the provider diff before apply. A lost response requires re-reading state, not retry."
    }
