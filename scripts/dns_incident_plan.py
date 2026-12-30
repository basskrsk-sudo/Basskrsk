"""Pure DNS incident planning only: no networking, credentials, or writes.
A future executor must read/reconcile after every operation. This is not a timer.
"""
from ipaddress import IPv4Address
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
         gates, samples, now, auto_enabled=False):
    if auto_enabled is not True:
        return hold("not_armed")
    if not ok_ip(main_ip) or not ok_ip(reserve_ip) or main_ip==reserve_ip:
        return hold("unknown_endpoints")
    if authorities_agree is not True or root_extra!=[] or root_a not in ([main_ip],[reserve_ip]):
        return hold("dns_ambiguous")
    if not isinstance(gates,dict) or any(gates.get(k) is not True for k in BASE_GATES):
        return hold("base_gate")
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
        "steps":[
            {"operation":"read_and_compare","expected_a":[source]},
            {"operation":"add_exact_a","ipaddr":target},
            {"operation":"read_and_compare","allowed_a_sets":[[target],sorted([source,target])]},
            {"operation":"remove_exact_old_a_if_still_present","content":source,"record_type":"A",
             "requires_target_verified":True},
            {"operation":"read_and_compare_authorities","expected_a":[target]},
        ],
        "writes_performed":0,
        "warning":"Plan only. Never remove all A, never touch NS/MX/TXT/CAA/pay/qr; a lost response requires reconciliation, not retry."
    }
