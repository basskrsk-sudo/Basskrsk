"""Public DNS and fixed synthetic static-site HTTP checks.
No registrar credentials, no DNS writes, no requests to reserve Yandex or
live webhooks. Two direct GETs of existing Amvera health endpoints.
"""
import http.client
import json
import re
import ssl
import subprocess
from ipaddress import IPv4Address

DOMAIN="xn--80adktilqfjfx.xn--p1ai"
STAGE="hvostmarket-edge.host67.net"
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
            if owner.rstrip(".").lower()==name.lower() and typ in ("A","AAAA","CNAME","HTTPS","NS","SOA","CAA"):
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
    return {}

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

def main():
    report=dns_inventory()
    # This is the technical hostname, NOT an approved custom-domain IP.
    stage=dig(STAGE,"A")
    synthetic={}
    for path in ("/api/yookassa-webhook","/api/max/webhook","/api/telegram/webhook-preflight","/api/create-payment"):
        synthetic[path]=request(STAGE,path,"POST")
    reject=all(isinstance(r.get("http"),int) and 400<=r["http"]<=599 and not r.get("redirect") for r in synthetic.values())
    report.update(read_only_dns=True,dns_writes=0,root=DOMAIN,
        technical_stage_dns_not_panel_ip=stage,
        direct_amvera_live=request(ORIGIN,"/api/live",host_header=DOMAIN),
        direct_amvera_checkout=request(ORIGIN,"/api/checkout-health",host_header=DOMAIN),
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
