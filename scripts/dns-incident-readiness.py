"""Public DNS and fixed synthetic static-site HTTP checks.
No registrar credentials, no DNS writes, no requests to reserve Yandex or
live webhooks. Four serial direct GETs of existing Amvera health endpoints.
"""
import hashlib
import http.client
import json
import re
import socket
import ssl
import subprocess
import sys
from pathlib import Path
from ipaddress import IPv4Address

DOMAIN="xn--80adktilqfjfx.xn--p1ai"
STAGE="hvostmarket-edge.host67.net"
TEST_HOST="edge-test."+DOMAIN
# Verified test address and certificate in run 52930561832.
# Not a verified production panel IP.
TEST_BASELINE_IP="82.148.241.230"
TEST_BASELINE_CERT="7602528382ece1220c0d03130b16607705f3cb479a4e3f591cc01cc3fc49bbec"
# RFC 5737 documentation address: DNS experiment only, never connect.
TEST_AWAY_IP="192.0.2.1"
TEST_PAGE_MARKER=b'<meta name="hm-release" content="hm-dns-incident-candidate-v1">'
ORIGIN="tajga-basskrsk.msk1.amvera.tech"
NS=("ns1.host67.com","ns2.host67.com","ns3.host67.com")
TLD="xn--p1ai"
MAIN_IP="185.147.26.234"
PROTECTED_CNAME={
    "pay":"d5d5naouddt051botnm9.kocrdvxt.apigw.yandexcloud.net.",
    "qr":"d5dq1bmrrc88057n5bub.wnq2w1o5.apigw.yandexcloud.net.",
}
CTX=ssl.create_default_context()

def dig(name, kind, ns=None, *, referral=False):
    cmd=["dig","+time=3","+tries=1","+noall","+answer","+comments"]
    if ns:cmd+=["@"+ns,"+norecurse"]
    if referral:cmd+=["+authority"]
    cmd += [name,kind]
    try:
        p=subprocess.run(cmd,capture_output=True,text=True,timeout=8,check=True)
        out=p.stdout
        status=re.search(r"status: ([A-Z]+)",out)
        flags=re.search(r"flags: ([^;]+);",out)
        if not status or not flags:return {"ok":False,"reason":"dns_unconfirmed"}
        aa="aa" in flags.group(1).split()
        rows=[]
        for line in out.splitlines():
            if not line or line.startswith(";"):continue
            fields=line.split(maxsplit=4)
            if len(fields)!=5 or fields[2]!="IN" or not fields[1].isdigit():continue
            owner,ttl,_,typ,value=fields
            if owner.rstrip(".").lower()==name.lower() and typ in ("A","AAAA","CNAME","HTTPS","SVCB","NS","SOA","CAA"):
                rows.append({"type":typ,"ttl":int(ttl),"value":value})
        return {"ok":status.group(1)=="NOERROR" and (aa or ns is None or referral),"aa":aa,"status":status.group(1),"rows":rows}
    except (OSError,subprocess.SubprocessError):
        return {"ok":False,"reason":"dns_probe_failed"}

def request(host,path,method="GET",host_header=None):
    conn=http.client.HTTPSConnection(host,timeout=10,context=CTX)
    try:
        headers={"User-Agent":"HM-DNS-incident-preflight/1","Cache-Control":"no-cache","Accept-Encoding":"identity"}
        if host_header:headers["Host"]=host_header
        body=None
        if method=="POST":
            body=b'{"probe":"HM_STATIC_SITE_TEST_ONLY"}'
            headers["Content-Type"]="application/json"
        conn.request(method,path,body=body,headers=headers)
        r=conn.getresponse()
        data=r.read(16385)
        result={"http":r.status,"tls":True,"redirect":bool(r.getheader("Location"))}
        if host==ORIGIN:
            result.update(origin_health(path,r.status,result["redirect"],data))
        return result
    except (OSError,http.client.HTTPException):
        return {"tls":False,"http":None}
    finally:conn.close()

def origin_health(path,status,redirect,body):
    try:
        data=json.loads(body)
    except (ValueError,TypeError):
        data={}
    ready=(status==200 and redirect is False and isinstance(data,dict) and data.get("status")=="ok")
    if path=="/api/live":
        return {"live":ready}
    if path=="/api/checkout-health":
        return {"checkout_ready":ready and data.get("code")=="ok"}
    if path=="/api/health":
        checks=data.get("checks") if isinstance(data,dict) else None
        return {"storage_ready":ready and isinstance(checks,dict)
                and checks.get("database")=="ok" and checks.get("storage")=="ok"}
    if path=="/api/qr-readiness":
        h=data.get("health") if isinstance(data,dict) else None
        c=data.get("checkout") if isinstance(data,dict) else None
        checks=h.get("checks") if isinstance(h,dict) else None
        return {"combined_ready":ready and type(data.get("version")) is int
                and data["version"]==1 and isinstance(h,dict) and h.get("status")=="ok"
                and isinstance(checks,dict) and checks.get("database")=="ok"
                and checks.get("storage")=="ok" and isinstance(c,dict)
                and c.get("status")=="ok" and c.get("code")=="ok"}
    return {}

def direct_origin_inventory(probe=request):
    """Fixed provider origin, canonical Host, independent from root DNS.
    One bounded serial GET per route. Never change current observer, timers,
    routing state, or payment status. This is diagnostic, not a recovery sample.
    """
    checks=(("live","/api/live","live"),
            ("storage","/api/health","storage_ready"),
            ("checkout","/api/checkout-health","checkout_ready"),
            ("combined","/api/qr-readiness","combined_ready"))
    results={name:probe(ORIGIN,path,host_header=DOMAIN) for name,path,_ in checks}
    def passed(name,key):
        row=results[name]
        return (row.get("http")==200 and row.get("tls") is True
                and row.get("redirect") is False and row.get(key) is True)
    ready={name:passed(name,key) for name,_,key in checks}
    return {"origin":ORIGIN,"canonical_host":DOMAIN,"checks":results,
            "all_routes_confirmed":all(ready.values()),
            "independent_health_routes_confirmed":all(ready[k] for k in ("live","storage","checkout")),
            "warm_first_combined_confirmed":ready["combined"],
            "running_monitor_origin_changed":False,
            "recovery_sample_verified":False,"activation_allowed":False,
            "dns_writes":0,"yandex_requests":0}

def values(result,typ):
    return sorted({row["value"].rstrip(".").lower() if typ=="NS" else row["value"]
                   for row in result.get("rows",[]) if row["type"]==typ})

def delegation_inventory(lookup):
    expected=sorted(NS)
    public=lookup(DOMAIN,"NS")
    tld=lookup(TLD,"NS")
    parents=values(tld,"NS")
    # Referrals from each registry nameserver are independent of cached
    # recursive answers. Do not query arbitrary values or accept partial lists.
    valid=(tld.get("ok") is True and 2<=len(parents)<=12 and
           all(re.fullmatch(r"[a-z0-9][a-z0-9.-]{0,251}[a-z0-9]",n) and "." in n for n in parents))
    parent_results={ns:lookup(DOMAIN,"NS",ns,referral=True) for ns in parents} if valid else {}
    parent_agree=bool(parent_results) and all(r.get("ok") is True and values(r,"NS")==expected for r in parent_results.values())
    public_agree=public.get("ok") is True and values(public,"NS")==expected
    return {"expected":expected,"public_agrees":public_agree,
            "registry_servers":len(parents),"registry_results":parent_results,
            "registry_agrees":parent_agree,"confirmed":public_agree and parent_agree}

def dns_inventory(lookup=dig):
    delegation=delegation_inventory(lookup)
    authority={ns:{typ:lookup(DOMAIN,typ,ns) for typ in ("A","AAAA","CNAME","HTTPS","NS","SOA")} for ns in NS}
    a=[authority[ns]["A"] for ns in NS]
    extras=[authority[ns][k] for ns in NS for k in ("AAAA","CNAME","HTTPS")]
    a_sets=[values(r,"A") for r in a]
    agree=(all(r.get("ok") is True and r.get("aa") is True for r in a)
           and len(a_sets[0])==1 and all(v==a_sets[0] for v in a_sets))
    ttl=[row["ttl"] for x in a for row in x.get("rows",[]) if row["type"]=="A"]
    only_a=all(r.get("ok") is True and r.get("aa") is True and not r.get("rows") for r in extras)
    ns_agree=all(authority[ns]["NS"].get("ok") is True and
                 authority[ns]["NS"].get("aa") is True and
                 values(authority[ns]["NS"],"NS")==sorted(NS) for ns in NS)
    protected={sub:{ns:{typ:lookup(sub+"."+DOMAIN,typ,ns) for typ in ("A","CNAME")} for ns in NS}
               for sub in ("pay","qr","www")}
    def exact_cname(sub,expected):
        return all(r.get("ok") is True and r.get("aa") is True and
                   values(r,"CNAME")==[expected] and not values(r,"A") and
                   all(v["type"]=="CNAME" for v in r.get("rows",[]))
                   for results in protected[sub].values() for r in results.values())
    protected_ok={sub:exact_cname(sub,target) for sub,target in PROTECTED_CNAME.items()}
    public_root=lookup(DOMAIN,"A")
    main_expected=agree and a_sets[0]==[MAIN_IP]
    public_match=agree and public_root.get("ok") is True and values(public_root,"A")==a_sets[0]
    ttl_ok=len(ttl)==len(NS) and all(type(v) is int and 1<=v<=300 for v in ttl)
    return {"delegation":delegation,"authority":authority,"authority_ns_agreement":ns_agree,
            "root_a_agreement":agree,"root_only_a_no_extra_addressing":only_a,
            "root_on_known_main":main_expected,"public_root_matches_authorities":public_match,
            "ttl_seconds":ttl,"ttl_at_most_300":ttl_ok,"protected_subdomain_dns":protected,
            "protected_gateway_cnames_match":protected_ok,
            "host67_dns_readiness":bool(delegation["confirmed"] and ns_agree and agree and only_a
                 and main_expected and public_match and ttl_ok and all(protected_ok.values()))}

def test_endpoint_ip(value):
    try:
        ip=IPv4Address(value)
        return (str(ip)==value and ip.is_global and not ip.is_multicast
                and not ip.is_reserved and value!=MAIN_IP)
    except (ValueError,TypeError):
        return False

def probe_test_certificate(ip):
    # Connect to the agreed public test address, but send only the fixed
    # test hostname as both SNI and Host. No redirects, POSTs or payment calls.
    if not test_endpoint_ip(ip):
        return {"tls":False,"reason":"invalid_test_ip"}
    conn=http.client.HTTPSConnection(TEST_HOST,timeout=10,context=CTX)
    raw=None
    try:
        raw=socket.create_connection((ip,443),timeout=10)
        conn.sock=CTX.wrap_socket(raw,server_hostname=TEST_HOST)
        cert=conn.sock.getpeercert()
        der=conn.sock.getpeercert(binary_form=True)
        result={"tls":True,"hostname_verified":True,
                "fingerprint_sha256":hashlib.sha256(der).hexdigest(),
                "not_before":cert.get("notBefore"),"not_after":cert.get("notAfter")}
        try:
            conn.request("GET","/",headers={"Host":TEST_HOST,
                "User-Agent":"HM-SSL-test-read-only/1","Accept-Encoding":"identity",
                "Cache-Control":"no-cache"})
            resp=conn.getresponse()
            body=resp.read(16385)
            result.update(http=resp.status,redirect=bool(resp.getheader("Location")),
                          candidate_page=(resp.status==200 and not resp.getheader("Location")
                                          and TEST_PAGE_MARKER in body))
        except (OSError,http.client.HTTPException):
            result.update(http=None,candidate_page=False,reason="http_unconfirmed")
        return result
    except ssl.SSLCertVerificationError:
        return {"tls":False,"reason":"certificate_verification_failed"}
    except (OSError,http.client.HTTPException):
        return {"tls":False,"reason":"tls_connection_unconfirmed"}
    finally:
        conn.close()
        if raw is not None:
            raw.close()

def test_diagnostic_baseline(report):
    """Only permit a read-only TLS observation when missing registry
    replies are the sole unresolved part of the production DNS check.
    Never substitute this result for the strict production gate.
    """
    if report.get("host67_dns_readiness") is True:
        return True
    delegation=report.get("delegation",{})
    results=delegation.get("registry_results",{})
    expected=sorted(NS)
    if not (delegation.get("public_agrees") is True
            and delegation.get("expected")==expected
            and isinstance(results,dict) and 2<=len(results)<=12
            and len(results)==delegation.get("registry_servers")):
        return False
    # At least two matching referrals; tolerate only transport failures,
    # never a conflicting, malformed or negative authoritative response.
    matched=0
    for response in results.values():
        if response.get("ok") is True and values(response,"NS")==expected:
            matched+=1
        elif response!={"ok":False,"reason":"dns_probe_failed"}:
            return False
    return (matched>=2 and matched<len(results)
            and all(report.get(k) is True for k in (
                "authority_ns_agreement","root_a_agreement",
                "root_only_a_no_extra_addressing","root_on_known_main",
                "public_root_matches_authorities","ttl_at_most_300"))
            and report.get("protected_gateway_cnames_match")=={"pay":True,"qr":True})

def isolated_test_inventory(lookup=dig,probe=probe_test_certificate,*,baseline_ok=False,
                            production_baseline_confirmed=False):
    result={"host":TEST_HOST,"dns_writes":0,"root_ssl_verified":False,
            "activation_allowed":False,"panel_ip_verified":False,
            "production_dns_baseline_confirmed":production_baseline_confirmed is True,
            "diagnostic_only":True}
    if baseline_ok is not True:
        return dict(result,reason="test_diagnostic_baseline_not_confirmed")
    kinds=("A","AAAA","CNAME","HTTPS","SVCB")
    auth={ns:{kind:lookup(TEST_HOST,kind,ns) for kind in kinds} for ns in NS}
    public={kind:lookup(TEST_HOST,kind) for kind in kinds}
    result["authorities"]={ns:{k:{"ok":v.get("ok"),"status":v.get("status"),
        "rows":v.get("rows",[])} for k,v in answers.items()} for ns,answers in auth.items()}
    result["public"]=public
    all_sets=[answers["A"] for answers in auth.values()]
    ips=values(all_sets[0],"A")
    single_a=(len(ips)==1 and all(x.get("ok") is True and x.get("aa") is True
              and values(x,"A")==ips for x in all_sets))
    extras_absent=all(v.get("ok") is True and v.get("aa") is True and not v.get("rows")
                       for ans in auth.values() for k,v in ans.items() if k!="A")
    public_match=(public["A"].get("ok") is True and values(public["A"],"A")==ips
                  and all(v.get("ok") is True and not v.get("rows")
                          for k,v in public.items() if k!="A"))
    result.update(authorities_single_a=single_a,other_addressing_absent=extras_absent,
                  public_matches=public_match,dns_ready=False)
    if not (single_a and extras_absent and public_match):
        return dict(result,reason="test_dns_not_confirmed")
    if ips[0] not in (TEST_BASELINE_IP,TEST_AWAY_IP):
        return dict(result,reason="unexpected_test_address")
    if not test_endpoint_ip(TEST_BASELINE_IP):
        return dict(result,reason="invalid_pinned_host67_ip")
    away=ips[0]==TEST_AWAY_IP
    result.update(dns_ready=True,test_public_ip=ips[0],
                  dns_points_away=away,probe_ip=TEST_BASELINE_IP,
                  certificate=probe(TEST_BASELINE_IP))
    cert=result["certificate"]
    valid=(cert.get("tls") is True and cert.get("hostname_verified") is True
           and cert.get("candidate_page") is True)
    same=cert.get("fingerprint_sha256")==TEST_BASELINE_CERT
    result.update(pinned_host67_https_ready=valid,
                  certificate_matches_initial_fingerprint=valid and same,
                  certificate_retained_while_dns_away=away and valid and same,
                  test_https_ready=not away and valid,
                  renewal_verified=False)
    return result

def node_origin_inventory():
    # Separate actual Node HTTPS candidate inspection; no fallback (would
    # repeat Amvera requests). No response bodies or secrets in diagnostics.
    try:
        proc=subprocess.run(["node",str(Path(__file__).with_name("reserve-origin-observer.cjs")),
                             "--inspect-direct"],capture_output=True,text=True,timeout=60,check=True)
        data=json.loads(proc.stdout)
        if (not isinstance(data,dict) or data.get("origin")!=ORIGIN
            or data.get("canonical_host")!=DOMAIN or data.get("transport")!="node_https_candidate"
            or data.get("activation_allowed") is not False
            or data.get("recovery_sample_verified") is not False
            or data.get("running_monitor_origin_changed") is not False
            or data.get("dns_writes")!=0 or data.get("yandex_requests")!=0
            or not isinstance(data.get("checks"),dict)
            or set(data["checks"])!={"live","storage","checkout","combined"}):
            raise ValueError("unexpected_node_report")
        return data
    except (OSError,ValueError,subprocess.SubprocessError):
        return {"origin":ORIGIN,"canonical_host":DOMAIN,"transport":"node_https_candidate",
                "checks":{key:{"http":None,"tls":False} for key in ("live","storage","checkout","combined")},
                "all_routes_confirmed":False,"reason":"node_diagnostic_unconfirmed",
                "activation_allowed":False,"recovery_sample_verified":False,
                "running_monitor_origin_changed":False,"dns_writes":0,"yandex_requests":0}

def main():
    if sys.argv[1:] not in ([],["--node-origin"]):
        raise SystemExit("unsupported diagnostic option")
    report=dns_inventory()
    test=isolated_test_inventory(baseline_ok=test_diagnostic_baseline(report),
                                 production_baseline_confirmed=report["host67_dns_readiness"])
    print("HOST67 TEST SSL: "+json.dumps(test,ensure_ascii=False),flush=True)
    # This is the technical hostname, NOT an approved custom-domain IP.
    stage=dig(STAGE,"A")
    synthetic={}
    for path in ("/api/yookassa-webhook","/api/max/webhook","/api/telegram/webhook-preflight","/api/create-payment"):
        synthetic[path]=request(STAGE,path,"POST")
    reject=all(isinstance(r.get("http"),int) and 400<=r["http"]<=599 and not r.get("redirect") for r in synthetic.values())
    direct=node_origin_inventory() if sys.argv[1:]==["--node-origin"] else direct_origin_inventory()
    print("HOST67 DIRECT ORIGIN: "+json.dumps(direct,ensure_ascii=False),flush=True)
    report.update(read_only_dns=True,dns_writes=0,root=DOMAIN,
        technical_stage_dns_not_panel_ip=stage,
        direct_amvera_live=direct["checks"]["live"],
        direct_amvera_checkout=direct["checks"]["checkout"],
        direct_origin_inventory=direct,
        synthetic_posts_to_static_test_site_only=synthetic,
        static_post_rejection_confirmed=reject,
        host67_dns_api_access_verified=False,
        host67_root_binding_verified=False,
        root_ssl_on_host67_verified=False,
        dns_write_contract_verified=False,activation_allowed=False,
        yandex_requests=0,payments_created=0)
    print("DNS INCIDENT READINESS: "+json.dumps(report,ensure_ascii=False),flush=True)
if __name__=="__main__":
    main()
