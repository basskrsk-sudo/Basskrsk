"""Read-only final domain migration preflight. Never writes DNS, certificates,
gateways, IAM or payments. Public lookups do NOT constitute a zone export."""
import datetime as dt
import ipaddress
import json
import re
import shlex
import subprocess
from concurrent.futures import ThreadPoolExecutor
from urllib.parse import urlencode

from reserve_rollout_preflight import (FOLDER,FUNCTIONS,GATEWAYS,MAIN_HOSTS,PAY_HOST,QR_ID,
    cloud_list,by_name,checkout_gateway,domains,spec,route_info,private_access,public_state,valid_id,QR_HOST)
from reserve_live_activation import REPAIR_TAG,TRIGGER_ID,CALLER_ID,TRIGGERS,timer_matches,timer_rule,timer_result
from reserve_scanner_release import TAGS,MANUAL_TAG,CONTACT_TAG,compatible,worker_tag,worker_status_ok,worker_ready_for

DNS="https://dns.api.cloud.yandex.net/dns/v1/zones"
CERT="https://certificate-manager.api.cloud.yandex.net/certificate-manager/v1/certificates"
ROOTS=tuple(sorted(MAIN_HOSTS))
QR_ROOT=PAY_HOST.removeprefix('pay.')
QR_NAME='qr.'+QR_ROOT
QR_CHALLENGE='_acme-challenge.'+QR_NAME
HOST_RE=re.compile(r"(?=.{1,253}$)(?:[a-z0-9_][a-z0-9_-]{0,62}\.)*[a-z0-9][a-z0-9-]{0,62}\.?$")
TYPES={"A","AAAA","CNAME","MX","TXT","CAA","NS","SRV","ANAME"}


def need(ok):
    if not ok:raise ValueError("Invalid or incomplete observation")


def fqdn(s):
    need(isinstance(s,str) and len(s)<=254)
    s=s.rstrip(".").encode("idna").decode("ascii").lower()
    need(HOST_RE.fullmatch(s))
    return s+"."


def normalized(typ,value):
    need(isinstance(value,str) and 0<len(value)<=4096)
    if typ in ("NS","CNAME","ANAME"):return fqdn(value)
    if typ in ("A","AAAA"):
        ip=ipaddress.ip_address(value)
        need(ip.version==(4 if typ=="A" else 6))
        return str(ip)
    if typ=="MX":
        priority,host=value.split()
        return str(int(priority))+" "+fqdn(host) if host!="." else str(int(priority))+" ."
    if typ=="TXT":
        return "".join(shlex.split(value)) if value.startswith('"') else value
    return " ".join(value.split())


def parse_dns(raw,name,typ,authority=False):
    name=fqdn(name)
    status=re.search(r"status:\s*([A-Z]+)",raw)
    flags=re.search(r"flags:\s*([^;]+);",raw)
    if not status or status.group(1) not in ("NOERROR","NXDOMAIN") or not flags or (authority and "aa" not in flags.group(1).split()):
        return None
    values=set();ttls=[]
    for line in raw.splitlines():
        if not line or line.startswith(";"):continue
        row=line.split(None,4)
        if len(row)!=5:continue
        owner,ttl,cls,kind,value=row
        if kind!=typ or cls!="IN" or fqdn(owner)!=name:continue
        need(ttl.isdecimal() and int(ttl)<=2147483647)
        values.add(normalized(typ,value));ttls.append(int(ttl))
    if status.group(1)=="NXDOMAIN" and values:return None
    return {"values":values,"ttl":min(ttls) if ttls else None}


def dig(name,typ,ns=None):
    need(typ in TYPES-{"ANAME"})
    name=fqdn(name)
    args=["dig","+time=3","+tries=1","+noall","+answer","+comments"]
    if ns:
        ns=fqdn(ns)
        need("_" not in ns)
        args.extend(["@"+ns,"+norecurse"])
    args.extend([name,typ])
    try:
        p=subprocess.run(args,capture_output=True,text=True,timeout=6,check=False)
        if p.returncode!=0 or len(p.stdout)>128000:return None
        return parse_dns(p.stdout,name,typ,bool(ns))
    except (OSError,ValueError,subprocess.TimeoutExpired):
        return None


def known_keys(root):
    root=fqdn(root)
    names={root:("A","AAAA","CNAME","MX","TXT","CAA","NS"),
           "www."+root:("A","AAAA","CNAME"),
           "_amvera."+root:("TXT",),
           "_acme-challenge."+root:("CNAME","TXT"),
           "_dmarc."+root:("TXT",),
           "pay."+root:("A","AAAA","CNAME"),
           "_acme-challenge.pay."+root:("CNAME","TXT")}
    return [(n,t) for n,types in names.items() for t in types]


def authoritative(root,lookup=dig):
    delegation=lookup(root,"NS")
    if not delegation or not 1<=len(delegation["values"])<=4:
        return {"nameservers":[],"records":{},"agreement":False}
    ns=sorted(delegation["values"])
    keys=known_keys(root)
    tasks=[(key,server) for key in keys for server in ns]
    def run(task):
        key,server=task
        return key,lookup(*key,server)
    results={}
    with ThreadPoolExecutor(max_workers=8) as pool:
        for key,result in pool.map(run,tasks):
            results.setdefault(key,[]).append(result)
    records={}
    for key,rows in results.items():
        if any(r is None for r in rows) or len({frozenset(r["values"]) for r in rows})!=1:
            records[key]=None
        else:
            values=rows[0]["values"]
            ttls=[r["ttl"] for r in rows if r["ttl"] is not None]
            records[key]={"values":values,"ttl":min(ttls) if ttls else None}
    root_ns=records.get((fqdn(root),"NS"))
    agreement=all(v is not None for v in records.values()) and bool(root_ns and root_ns["values"]==set(ns))
    return {"nameservers":ns,"records":records,"agreement":agreement}


def bounded_rows(r,key,limit=500):
    need(isinstance(r,dict) and not r.get("nextPageToken"))
    rows=r.get(key,[])
    need(isinstance(rows,list) and len(rows)<=limit and all(isinstance(x,dict) for x in rows))
    return rows


def zone_records(rows,root):
    result={};root=fqdn(root)
    for row in rows:
        name=row.get("name")
        # Wildcards are valid zone records; they must not be discarded.
        n="*."+fqdn(name[2:]) if isinstance(name,str) and name.startswith("*.") else fqdn(name)
        typ=row.get("type")
        need(n==root or n.endswith("."+root))
        if typ=="SOA":continue
        need(isinstance(typ,str) and re.fullmatch(r"[A-Z0-9]{1,20}",typ))
        k=(n,typ);data=row.get("data")
        need(k not in result and isinstance(data,list) and 0<len(data)<=100)
        result[k]={normalized(typ,v) for v in data}
    return result


def compare(root,observed,zone):
    keys=known_keys(root);records=observed["records"]
    mismatches=[];missing=[];unverified=[];unexpected=[]
    for name,typ in keys:
        if typ=="NS":continue
        key=(name,typ);p=records.get(key)
        if p is None:unverified.append(key);continue
        cloud=zone.get(key,set())
        if p["values"] and not cloud:missing.append(key)
        elif not p["values"] and cloud:unexpected.append(key)
        elif p["values"]!=cloud:mismatches.append(key)
    extra=sum(k not in keys for k in zone)
    def refs(values):return [{"name":n.removesuffix(fqdn(root)).rstrip(".") or "@","type":t} for n,t in values]
    return {"missingKnown":refs(missing),"differentKnown":refs(mismatches),"additionalKnown":refs(unexpected),
            "unverifiedKnown":refs(unverified),"otherCloudRecordSets":extra,
            "knownRecordParity":observed["agreement"] and not(missing or mismatches or unexpected or unverified),
            "fullRegistrarExportVerified":False}


def safe_error(e):
    m=re.search(r"HTTP (401|403|404|429|5[0-9]{2})$",str(e))
    return "http_"+m.group(1) if m else "unavailable_or_invalid"


def certificates(rows,root,now):
    domain=fqdn(root)
    found=[]
    for c in rows:
        values=c.get("domains",[])
        if not isinstance(values,list) or domain not in {fqdn(v) for v in values if isinstance(v,str) and not v.startswith("*.")}:continue
        need(c.get("folderId")==FOLDER and valid_id(c.get("id")))
        status=c.get("status")
        if status not in {"ISSUED","RENEWING","VALIDATING","INVALID","REVOKED","RENEWAL_FAILED"}:status="unknown"
        days=None
        try:days=int((dt.datetime.fromisoformat(c["notAfter"].replace("Z","+00:00"))-now).total_seconds()//86400)
        except (KeyError,ValueError,TypeError):pass
        found.append({"status":status,"daysRemaining":days,"usable":status in {"ISSUED","RENEWING"} and days is not None and days>=7 and not c.get("incompleteChain")})
    return {"count":len(found),"usable":any(c["usable"] for c in found),"states":found}


def reserve(request,get,public,now):
    fs=cloud_list(get,FUNCTIONS+"/functions","functions")
    f=by_name(fs,"hvostmarket-emergency-payment");need(f and f.get("status")=="ACTIVE")
    fid=f["id"];need(private_access(get,fid))
    gateways=cloud_list(get,GATEWAYS,"apiGateways")
    g=checkout_gateway(gateways);need(g and g.get("status")=="ACTIVE" and domains(g)=={PAY_HOST})
    info,tag=route_info(spec(get,g),fid)
    need(tag in TAGS and info["singleVersion"] and info["singleInvoker"] and not info["unexpectedPaths"])
    if tag!=REPAIR_TAG:
        from reserve_rollout_preflight import version
        original=version(get,fid,REPAIR_TAG)
        compatible(original,original["environment"],REPAIR_TAG)
        compatible(version(get,fid,tag),original["environment"],tag)
    q=[x for x in gateways if x.get("id")==QR_ID and x.get("folderId")==FOLDER]
    need(len(q)==1 and q[0].get("status")=="ACTIVE")
    timer=get(TRIGGERS+"/"+TRIGGER_ID)
    actual_worker=worker_tag(timer,fid,CALLER_ID)
    need(worker_ready_for(tag,actual_worker))
    if actual_worker in (MANUAL_TAG,CONTACT_TAG):
        from reserve_rollout_preflight import version
        original=version(get,fid,REPAIR_TAG)
        compatible(version(get,fid,actual_worker),original["environment"],actual_worker)
    response=request("https://functions.yandexcloud.net/"+fid+"?"+urlencode({"tag":actual_worker,"integration":"raw"}),{"action":"reserve-maintenance-status"},label="Read existing reserve heartbeat")
    status=json.loads(response["body"])
    need(response.get("statusCode")==200 and status.get("ok") is True and status.get("release")==REPAIR_TAG)
    checks=public_state(public)
    return {"release":tag,"maintenanceRelease":REPAIR_TAG,"maintenanceVersion":actual_worker,"sixRoutes":True,"timerFresh":worker_status_ok(status,actual_worker,int(now.timestamp()*1000)),
            "publicForm":checks["formAvailable"],"qrRoutes":checks["qrRedirects"],
            "mainDomainsAttached":sorted(domains(q[0])&MAIN_HOSTS),"paymentCreationTested":False}


def qr_dns(lookup=dig):
    """Query every authoritative NS for just the new QR and ACME names.
    Do not export arbitrary TXT content or modify existing zone records."""
    delegation=lookup(QR_ROOT,"NS")
    if not delegation or not 1<=len(delegation["values"])<=4:
        return {"nameservers":[],"agreement":False,"state":"unconfirmed"}
    ns=sorted(delegation["values"])
    keys=[(QR_NAME,"A"),(QR_NAME,"AAAA"),(QR_NAME,"CNAME"),
          (QR_CHALLENGE,"CNAME"),(QR_CHALLENGE,"TXT"),(QR_NAME,"CAA")]
    def run(task):
        name,typ,server=task
        return (name,typ),lookup(name,typ,server)
    results={}
    with ThreadPoolExecutor(max_workers=8) as pool:
        for key,row in pool.map(run,[(n,t,s) for n,t in keys for s in ns]):
            results.setdefault(key,[]).append(row)
    agreed={}
    for key,rows in results.items():
        if all(r is not None for r in rows) and len({frozenset(r["values"]) for r in rows})==1:
            agreed[key]=rows[0]["values"]
    complete=len(agreed)==len(keys)
    cname=agreed.get((QR_NAME,"CNAME"),set())
    addresses=bool(agreed.get((QR_NAME,"A")) or agreed.get((QR_NAME,"AAAA")))
    challenge=agreed.get((QR_CHALLENGE,"CNAME"),set())
    return {"nameservers":ns,"agreement":complete,
        "state":("gateway_cname" if cname=={fqdn(QR_HOST)} and not addresses else
                 "occupied" if cname or addresses else "absent") if complete else "unconfirmed",
        "qrCname":sorted(cname),"addressRecordsPresent":addresses,
        "challengeCname":sorted(challenge),
        "challengeTxtPresent":bool(agreed.get((QR_CHALLENGE,"TXT"))),
        "caaPresent":bool(agreed.get((QR_NAME,"CAA")))}


def qr_certificates(rows,now):
    """Only certificates covering this exact name or its one-level wildcard.
    No certificate contents, private keys or unrelated certificate names."""
    found=[]
    for c in rows:
        names=c.get("domains",[])
        if not isinstance(names,list):continue
        matched=set()
        for name in names:
            if not isinstance(name,str):continue
            if name.startswith("*."):
                if fqdn(name[2:])==fqdn(QR_ROOT):matched.add("wildcard")
            elif fqdn(name)==fqdn(QR_NAME):matched.add("exact")
        if not matched:continue
        need(c.get("folderId")==FOLDER and valid_id(c.get("id")))
        days=None
        try:days=int((dt.datetime.fromisoformat(c["notAfter"].replace("Z","+00:00"))-now).total_seconds()//86400)
        except (KeyError,ValueError,TypeError):pass
        state=c.get("status")
        if state not in {"ISSUED","RENEWING","VALIDATING","INVALID","REVOKED","RENEWAL_FAILED"}:state="unknown"
        found.append({"id":c["id"],"coverage":sorted(matched),"status":state,"daysRemaining":days,
            "usable":state in {"ISSUED","RENEWING"} and days is not None and days>=7 and not c.get("incompleteChain")})
    return {"count":len(found),"usable":any(c["usable"] for c in found),"candidates":found}


def qr_gateway(get):
    g=get(GATEWAYS+"/"+QR_ID)
    need(g.get("id")==QR_ID and g.get("folderId")==FOLDER)
    actual=fqdn(g.get("domain"))
    need(actual==fqdn(QR_HOST))
    entries=g.get("attachedDomains",[])
    need(isinstance(entries,list) and len(entries)<=50 and all(isinstance(d,dict) and isinstance(d.get("domain"),str) for d in entries))
    matches=[d for d in entries if fqdn(d["domain"])==fqdn(QR_NAME)]
    need(len(matches)<=1)
    item=matches[0] if matches else {}
    cert=item.get("certificateId")
    if cert is not None:need(valid_id(cert))
    return {"active":g.get("status")=="ACTIVE","technicalHostname":actual.rstrip("."),
        "customDomainAttached":bool(matches),"customDomainEnabled":item.get("enabled") is True,
        "certificateId":cert,"otherAttachedDomains":len(entries)-len(matches)}


def qr_zone(zones,public_dns):
    matches=[z for z in zones if fqdn(z.get("zone"))==fqdn(QR_ROOT) and "publicVisibility" in z]
    need(len(matches)<=1)
    if not matches:return {"status":"public_zone_missing","authoritativeInCloud":False}
    z=matches[0];need(z.get("folderId")==FOLDER and valid_id(z.get("id")))
    nameservers=public_dns.get("nameservers",[])
    # Public Cloud DNS uses these provider NS. Zone existence alone does
    # not establish delegation or permission to write.
    delegated=bool(nameservers) and set(nameservers)=={"ns1.yandexcloud.net.","ns2.yandexcloud.net."}
    return {"status":"public_zone_present","zoneId":z["id"],"authoritativeInCloud":delegated,
        "writePermissionTested":False}


def audit(request,public,lookup=dig):
    now=dt.datetime.now(dt.timezone.utc)
    get=lambda url:request(url,label="Read-only cloud inspection")
    report={"readOnly":True,"automaticSwitchEnabled":False,"domains":{}}
    def safe(fn):
        try:return fn()
        except (Exception,SystemExit) as e:return {"status":safe_error(e)}
    report["reserve"]=safe(lambda:reserve(request,get,public,now))
    print("Reserve heartbeat readback: "+json.dumps(report["reserve"],sort_keys=True),flush=True)
    certs=safe(lambda:bounded_rows(get(CERT+"?"+urlencode({"folderId":FOLDER,"pageSize":"100","view":"BASIC"})),"certificates",100))
    zones=safe(lambda:bounded_rows(get(DNS+"?"+urlencode({"folderId":FOLDER,"pageSize":"100"})),"dnsZones",100))
    # Keep QR-specific evidence independent of older reserve-release pins.
    qdns=safe(lambda:qr_dns(lookup))
    qr={"name":QR_NAME,"dns":qdns,"gateway":safe(lambda:qr_gateway(get)),
        "certificates":safe(lambda:qr_certificates(certs,now)) if isinstance(certs,list) else certs,
        "cloudDNS":safe(lambda:qr_zone(zones,qdns)) if isinstance(zones,list) else zones,
        "dnsChanged":False,"certificatesChanged":False,"gatewayChanged":False,
        "productionRootChanged":False,"paymentsCreated":0}
    report["qrSubdomain"]=qr
    print("QR subdomain readiness: "+json.dumps(qr,sort_keys=True),flush=True)
    for root in ROOTS:
        name=fqdn(root);entry={}
        obs=authoritative(root,lookup)
        entry["publicDNS"]={"nameservers":obs["nameservers"],"authoritativeAgreement":obs["agreement"],
            "rootIPv4":sorted((obs["records"].get((name,"A")) or {}).get("values",[])),
            "rootTTL":(obs["records"].get((name,"A")) or {}).get("ttl"),
            "rootIPv6Present":bool((obs["records"].get((name,"AAAA")) or {}).get("values")),
            "payCname":sorted((obs["records"].get(("pay."+name,"CNAME")) or {}).get("values",[]))}
        entry["certificate"]=safe(lambda:certificates(certs,root,now)) if isinstance(certs,list) else certs
        if isinstance(zones,list):
            def zone():
                matches=[z for z in zones if fqdn(z.get("zone"))==name and "publicVisibility" in z]
                need(len(matches)<=1)
                if not matches:return {"status":"public_zone_missing","fullRegistrarExportVerified":False}
                z=matches[0]
                need(z.get("folderId")==FOLDER and valid_id(z.get("id")))
                rows=bounded_rows(get(DNS+"/"+z["id"]+":listRecordSets?pageSize=500"),"recordSets")
                recordsets=zone_records(rows,root)
                return {"status":"public_zone_present","recordSetCount":len(recordsets),**compare(root,obs,recordsets)}
            entry["cloudDNS"]=safe(zone)
        else:entry["cloudDNS"]=zones
        report["domains"][root]=entry
    report["requiredBeforeDelegation"]="Verify complete export of each registrar DNS zone; preserve all records and validate TLS. Public DNS lookups cannot prove full parity."
    print("Reserve domain readiness: "+json.dumps(report,sort_keys=True),flush=True)
    return report
