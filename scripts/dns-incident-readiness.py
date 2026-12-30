"""Public DNS and fixed synthetic static-site HTTP checks.
No registrar credentials, no DNS writes, no requests to reserve Yandex or
live webhooks. One direct read of the existing Amvera liveness endpoint.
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
NS=("ns1.reg.ru","ns2.reg.ru")
CTX=ssl.create_default_context()

def dig(name, kind, ns=None):
    cmd=["dig","+time=3","+tries=1","+noall","+answer","+comments"]
    if ns:cmd+=["@"+ns,"+norecurse"]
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
        return {"ok":status.group(1)=="NOERROR" and (aa or ns is None),"aa":aa,"status":status.group(1),"rows":rows}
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
            try:result["live"]=r.status==200 and json.loads(data).get("status")=="ok"
            except (ValueError,AttributeError):result["live"]=False
        return result
    except (OSError,http.client.HTTPException):
        return {"tls":False,"http":None}
    finally:conn.close()

def main():
    authority={ns:{typ:dig(DOMAIN,typ,ns) for typ in ("A","AAAA","CNAME","HTTPS","NS","SOA")} for ns in NS}
    a=[authority[ns]["A"] for ns in NS]
    extras=[authority[ns][k] for ns in NS for k in ("AAAA","CNAME","HTTPS")]
    a_sets=[sorted(row["value"] for row in x.get("rows",[]) if row["type"]=="A") for x in a]
    agree=all(x["ok"] for x in a) and a_sets[0]==a_sets[1] and len(a_sets[0])==1
    ttl=[row["ttl"] for x in a for row in x.get("rows",[]) if row["type"]=="A"]
    only_a=all(x["ok"] and not x.get("rows") for x in extras)
    protected={sub: {typ:dig(sub+"."+DOMAIN,typ,NS[0]) for typ in ("A","CNAME")} for sub in ("pay","qr","www")}
    # This is the technical hostname, NOT an approved custom-domain IP.
    stage=dig(STAGE,"A")
    synthetic={}
    for path in ("/api/yookassa-webhook","/api/max/webhook","/api/telegram/webhook-preflight","/api/create-payment"):
        synthetic[path]=request(STAGE,path,"POST")
    reject=all(isinstance(r.get("http"),int) and 400<=r["http"]<=599 and not r.get("redirect") for r in synthetic.values())
    report={"read_only_dns":True,"dns_writes":0,"root":DOMAIN,"authority":authority,
            "root_a_agreement":agree,"root_only_a_no_extra_addressing":only_a,
            "ttl_seconds":ttl,"ttl_at_most_300":bool(ttl) and max(ttl)<=300,
            "protected_subdomain_dns":protected,
            "technical_stage_dns_not_panel_ip":stage,
            "direct_amvera_live":request(ORIGIN,"/api/live",host_header=DOMAIN),
            "synthetic_posts_to_static_test_site_only":synthetic,
            "static_post_rejection_confirmed":reject,
            "registrar_api_access_verified":False,"root_ssl_on_host67_verified":False,
            "dns_write_contract_verified":False,"activation_allowed":False,
            "yandex_requests":0,"payments_created":0}
    print("DNS INCIDENT READINESS: "+json.dumps(report,ensure_ascii=False),flush=True)
if __name__=="__main__":
    main()
