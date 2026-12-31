"""Supervised, read-only apex SSL experiment. No DNS preview/apply, domain
attachment, publication, cloud calls, payment or runtime configuration.
Only the reviewed original Amvera IP and isolated-test Host67 IP are allowed.
The latter must be reconfirmed in the actual apex attachment panel.
"""
import hashlib
import hmac
import http.client
import importlib.util
import json
import os
from pathlib import Path
import re
import socket
import ssl
import sys
from concurrent.futures import ThreadPoolExecutor

def load(name,filename):
    spec=importlib.util.spec_from_file_location(name,Path(__file__).with_name(filename))
    module=importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module

d=load("host67_dns_readonly","host67-dns-readiness.py")
pub=load("public_dns_readonly","dns-incident-readiness.py")
MAIN=d.KNOWN_MAIN
RESERVE=pub.TEST_BASELINE_IP
DOMAIN=d.DOMAIN
BASELINE="7cf42d3af95a5bdfbe4a5d0d1f1e20a708c0a2dfc4d8e2629c0eebe24bc0345f"
MARKER=re.compile(r"[0-9a-f]{64}")
ADDRESSING=("A","AAAA","CNAME","HTTPS","SVCB")
ASSET=Path(__file__).resolve().parents[1]/"edge/host67-dns-incident/incident.js"
def need(ok,reason):
    d.p.need(ok,reason)

def phase_args(phase,marker="",certificate="",panel_ip="",panel_confirmed=False):
    need(phase in ("before","during","after"),"trial_phase")
    if phase=="before":
        need(not marker and not certificate and not panel_ip and panel_confirmed is False,"before_args")
    else:
        need(isinstance(marker,str) and MARKER.fullmatch(marker) is not None,"protected_marker_required")
        need(panel_confirmed is True and panel_ip==RESERVE,"reviewed_panel_ip_required")
        need((phase=="during" and not certificate) or
             (phase=="after" and isinstance(certificate,str) and MARKER.fullmatch(certificate) is not None),
             "certificate_fingerprint_required")

def snapshot(rows,revision,token,phase,marker=""):
    report=d.summarize(rows,revision)
    need(report["active"] and report["routing_absent"] and len(rows)==7
         and all(report["protected_cnames_match"].values()),"trial_zone_shape")
    original=[r for r in rows if not(d.owner(r["name"])==DOMAIN and r["type"]=="A")]
    apex=[r for r in rows if r not in original]
    expected=RESERVE if phase=="during" else MAIN
    need(len(apex)==1 and apex[0]["value"]==expected and apex[0]["ttl"]==300,
         "unexpected_apex_a")
    need(not any(d.owner(r["name"])==DOMAIN and r["type"] in ADDRESSING for r in original),
         "extra_apex_addressing")
    need(not any(d.owner(r["name"]).startswith("*.") or
         d.owner(r["name"])==d.TEST_HOST or d.owner(r["name"]).endswith("."+d.TEST_HOST) for r in original),
         "unexpected_test_or_wildcard")
    if phase=="before":
        initial=d.experiment_snapshot(rows,revision,token)
        need(initial["non_test_records_marker_v1"]==BASELINE and initial["test_name_preflight_ok"],
             "known_original_zone_changed")
    key=hmac.new(token.encode("ascii"),b"HM_HOST67_APEX_TRIAL_PROTECTED_V1",hashlib.sha256).digest()
    encoded=json.dumps(sorted(original,key=d.record_id),sort_keys=True,ensure_ascii=True,separators=(",",":")).encode("ascii")
    actual=hmac.new(key,encoded,hashlib.sha256).hexdigest()
    if phase!="before":need(hmac.compare_digest(actual,marker),"protected_records_changed")
    return {"revision":revision,"publication_revision":revision,"record_count":7,
            "protected_record_count":6,"protected_records_marker":actual,
            "expected_root_a":expected,"ttl":300,"active":True,"routing_absent":True}

def public_check(expected,lookup=pub.dig):
    # These are DNS lookups, not reserve application requests. Parallelize
    # only independent DNS queries; never start multiple SQLite-backed GETs.
    jobs=[(DOMAIN,typ,ns) for ns in pub.NS for typ in (*ADDRESSING,"NS")]
    jobs += [(DOMAIN,typ,None) for typ in (*ADDRESSING,"NS")]
    jobs += [(sub+"."+DOMAIN,"CNAME",ns) for sub in d.PROTECTED for ns in pub.NS]
    with ThreadPoolExecutor(max_workers=8) as pool:
        answers=dict(zip(jobs,pool.map(lambda q:lookup(*q),jobs)))
    def good(name,typ,ns,wanted,ttl=False):
        a=answers[(name,typ,ns)]
        return (a.get("ok") is True and (ns is None or a.get("aa") is True)
                and pub.values(a,typ)==wanted and len(a.get("rows",[]))==len(wanted)
                and (not ttl or a["rows"][0]["ttl"]==300))
    authoritative=all(good(DOMAIN,"A",ns,[expected],True)
        and all(good(DOMAIN,t,ns,[]) for t in ADDRESSING[1:])
        and good(DOMAIN,"NS",ns,sorted(pub.NS))
        and all(good(sub+"."+DOMAIN,"CNAME",ns,[target]) for sub,target in d.PROTECTED.items())
        for ns in pub.NS)
    recursive=good(DOMAIN,"A",None,[expected]) and all(good(DOMAIN,t,None,[]) for t in ADDRESSING[1:]) and good(DOMAIN,"NS",None,sorted(pub.NS))
    return {"authorities_confirmed":authoritative,"recursive_confirmed":recursive,
            "public_confirmed":authoritative and recursive}

def pinned_get(ip,path):
    need((ip==MAIN and path=="/api/checkout-health") or
         (ip==RESERVE and path in ("/","/incident.js")),"pinned_destination_guard")
    conn=http.client.HTTPSConnection(DOMAIN,timeout=8,context=pub.CTX)
    raw=None
    try:
        raw=socket.create_connection((ip,443),timeout=8)
        conn.sock=pub.CTX.wrap_socket(raw,server_hostname=DOMAIN)
        der=conn.sock.getpeercert(binary_form=True)
        cert=conn.sock.getpeercert()
        result={"tls":True,"hostname_verified":True,"fingerprint":hashlib.sha256(der).hexdigest(),
                "valid_until":cert.get("notAfter")}
        conn.request("GET",path,headers={"Host":DOMAIN,"Cache-Control":"no-cache",
                     "Accept-Encoding":"identity","User-Agent":"HM-apex-ssl-trial/1"})
        resp=conn.getresponse()
        body=resp.read(131073)
        result.update(http=resp.status,redirect=bool(resp.getheader("Location")))
        if len(body)>131072:result["oversized"]=True;body=b""
        if ip==MAIN:
            result.update(pub.origin_health(path,resp.status,result["redirect"],body))
        elif path=="/":
            result["candidate_page"]=pub.TEST_PAGE_MARKER in body
        else:
            local=ASSET.read_bytes()
            result["exact_disarmed_asset"]=(local.count(b"const ROOT_INCIDENT_ARMED=false;")==1 and body==local)
        return result
    except ssl.SSLCertVerificationError:
        return {"tls":False,"reason":"certificate_verification_failed"}
    except (OSError,http.client.HTTPException):
        return {"tls":False,"reason":"connection_unconfirmed"}
    finally:
        conn.close()
        if raw is not None:raw.close()

def ok_https(r):
    return r.get("tls") is True and r.get("hostname_verified") is True and r.get("http")==200 and r.get("redirect") is False and isinstance(r.get("fingerprint"),str) and MARKER.fullmatch(r["fingerprint"]) is not None

def inspect(client,token,phase,marker="",certificate="",panel_ip="",panel_confirmed=False,lookup=pub.dig,probe=pinned_get):
    phase_args(phase,marker,certificate,panel_ip,panel_confirmed)
    client.initialize()
    rows,revision,_=d.read_zone(client)
    state=snapshot(rows,revision,token,phase,marker)
    report={"phase":phase,**state,"phase_ready":False,"activation_allowed":False,
            "renewal_verified":False,"zone_backup_verified":False,"dns_writes":0,"preview_calls":0,"yandex_requests":0}
    dns=public_check(state["expected_root_a"],lookup)
    report.update(dns)
    if not dns["public_confirmed"]:
        return dict(report,reason="public_dns_unconfirmed")
    main=probe(MAIN,"/api/checkout-health")
    report["main_pinned_checkout"]=main
    if not(ok_https(main) and main.get("checkout_ready") is True):
        return dict(report,reason="main_checkout_unconfirmed")
    if phase!="before":
        page=probe(RESERVE,"/")
        report["reserve_root_certificate"]=page
        if not(ok_https(page) and page.get("candidate_page") is True):
            return dict(report,reason="reserve_root_ssl_unconfirmed")
        if phase=="after" and page["fingerprint"]!=certificate:
            return dict(report,reason="reserve_certificate_changed")
        asset=probe(RESERVE,"/incident.js")
        report["reserve_disarmed_asset"]=asset
        if not(ok_https(asset) and asset.get("exact_disarmed_asset") is True and asset["fingerprint"]==page["fingerprint"]):
            return dict(report,reason="reserve_bundle_unconfirmed")
        report["reserve_certificate_fingerprint"]=page["fingerprint"]
        report["root_ssl_retained_after_restore"]=phase=="after"
    # Check the zone again after network probes; tolerate neither a concurrent
    # edit nor a changed record ID. No authorization even on positive result.
    after,rev,_=d.read_zone(client)
    need(rev==revision and sorted(after,key=d.record_id)==sorted(rows,key=d.record_id),"zone_changed_during_trial_audit")
    report["phase_ready"]=True
    return report

def main():
    phase=os.environ.get("HM_ROOT_TRIAL_PHASE","before")
    marker=os.environ.get("HM_ROOT_TRIAL_MARKER","")
    cert=os.environ.get("HM_ROOT_TRIAL_CERT","")
    ip=os.environ.get("HM_ROOT_TRIAL_PANEL_IP","")
    confirmed=os.environ.get("HM_ROOT_TRIAL_PANEL_CONFIRMED","")=="true"
    token=os.environ.get("HM_HOST67_DNS_READ_TOKEN","")
    need(bool(token),"missing_read_only_token")
    result=inspect(d.DNSMCP(token),token,phase,marker,cert,ip,confirmed)
    print("HOST67 ROOT TRIAL: "+json.dumps(result,ensure_ascii=False),flush=True)
    if not result["phase_ready"]:sys.exit(1)
if __name__=="__main__":
    try:main()
    except d.p.Guard as exc:
        code=str(exc)
        print("HOST67 ROOT TRIAL STOP: "+(code if re.fullmatch(r"[a-z_]{1,80}",code) else "guard"),flush=True)
        sys.exit(1)
    except Exception:
        print("HOST67 ROOT TRIAL STOP: unexpected_response_or_transport",flush=True)
        sys.exit(1)
