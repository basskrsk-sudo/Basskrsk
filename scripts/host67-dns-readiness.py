"""Read-only Host67 DNS inventory and opt-in preview rehearsal. Never apply changes.
The static publisher's existing token and exact scope are not modified.
Unknown provider response shapes are reported as field names, never values.
"""
import importlib.util
import hashlib
import hmac
import json
import os
from pathlib import Path
import re
import sys

spec=importlib.util.spec_from_file_location("static_probe",Path(__file__).with_name("host67-free-probe.py"))
p=importlib.util.module_from_spec(spec)
spec.loader.exec_module(p)
from dns_incident_plan import DOMAIN

SCOPE=frozenset(("list_dns_zones","get_dns_zone","preview_dns_changes"))
READS=frozenset(("list_dns_zones","get_dns_zone"))
KNOWN_MAIN="185.147.26.234"
TEST_HOST="edge-test."+DOMAIN
PROTECTED={"pay":"d5d5naouddt051botnm9.kocrdvxt.apigw.yandexcloud.net.",
           "qr":"d5dq1bmrrc88057n5bub.wnq2w1o5.apigw.yandexcloud.net."}
MAX_PAGES=10
# Do not expose arbitrary provider field names or values (including TXT).
FIELDS=frozenset(("zone","zones","name","domain","hostname","state","status","revision",
    "publication_revision","records","items","next_offset","offset","total","count","id",
    "type","ttl","value","content","routes","routing_pro","routing_editable",
    "eligible_domains","serial","record_id","rrtype","data","result","record","owner",
    "rrsets","published","zone_id","pagination","has_more","ns","nameservers",
    "preview_id","before","after","diff","added","removed","add","remove","remove_ids",
    "records_before","records_after","routes_before","routes_after","warnings","changes"))

def log(**fields):
    print("HOST67 DNS: "+json.dumps(fields,ensure_ascii=False),flush=True)

def shape(obj):
    if not isinstance(obj,dict):
        return {"object":False}
    keys=set(obj)
    return {"fields":sorted(keys&FIELDS),"other_fields":len(keys-FIELDS)}

def schema_args(schema,values):
    p.need(isinstance(schema,dict) and schema.get("type")=="object","dns_schema")
    props=schema.get("properties")
    required=schema.get("required",[])
    p.need(isinstance(props,dict) and isinstance(required,list)
           and set(required)<=set(values)<=set(props),"dns_schema_arguments")
    for k,v in values.items():
        field=props[k]
        typ="integer" if type(v) is int else "string"
        p.need(isinstance(field,dict) and field.get("type")==typ,"dns_schema_type")
    return values

class DNSMCP(p.MCP):
    def __init__(self,token):
        p.need(isinstance(token,str) and token.startswith("h67_mcp_"),"restricted_dns_token_required")
        super().__init__(token)
        self.schemas=None

    def initialize(self):
        r=self.request("initialize",{"protocolVersion":self.protocol,"capabilities":{},
            "clientInfo":{"name":"hvostmarket-dns-readonly","version":"1.0"}})
        version=r.get("protocolVersion")
        p.need(version in ("2024-11-05","2025-03-26","2025-06-18","2025-11-25"),"rpc_protocol")
        self.protocol=version
        self.request("notifications/initialized",{},notification=True)
        result=self.request("tools/list",{})
        listed=result.get("tools")
        p.need(isinstance(listed,list) and not result.get("nextCursor")
               and all(isinstance(t,dict) and isinstance(t.get("name"),str) for t in listed),"tools_list")
        names={t["name"] for t in listed}
        log(stage="scope",expected_present=SCOPE<=names,extra_tools=len(names-SCOPE))
        p.need(names==SCOPE and len(listed)==len(SCOPE),"dns_scope_not_exact")
        schemas={t["name"]:t.get("inputSchema") for t in listed}
        schema_args(schemas["list_dns_zones"],{})
        schema_args(schemas["get_dns_zone"],{"zone":DOMAIN,"offset":0})
        preview=schemas["preview_dns_changes"]
        p.need(isinstance(preview,dict) and preview.get("type")=="object"
               and isinstance(preview.get("properties"),dict),"preview_schema")
        props=preview["properties"]
        p.need({"zone","revision","remove_ids","add"}<=set(props),"preview_schema_fields")
        log(stage="documented_schema",read_args_verified=True,preview_fields_present=True)
        self.schemas=schemas

    def call(self,name,args):
        p.need(self.schemas is not None and name in READS,"dns_read_only")
        schema_args(self.schemas[name],args)
        if name=="list_dns_zones":
            p.need(args=={},"dns_list_args")
        else:
            p.need(set(args)=={"zone","offset"} and args["zone"]==DOMAIN
                   and type(args["offset"]) is int and 0<=args["offset"]<=1000,"dns_zone_args")
        return self._invoke(name,args)

    def _invoke(self,name,args):
        result=self.request("tools/call",{"name":name,"arguments":args})
        p.need(result.get("isError") is not True,"dns_tool_error")
        if isinstance(result.get("structuredContent"),dict):
            return result["structuredContent"]
        content=result.get("content")
        p.need(isinstance(content,list) and len(content)==1 and isinstance(content[0],dict)
               and content[0].get("type")=="text","dns_tool_result_format")
        value=json.loads(content[0]["text"])
        p.need(isinstance(value,dict),"dns_result_object")
        return value

class DNSPreviewMCP(DNSMCP):
    """Fixed preview only. Generic call() remains restricted to reads."""
    def rehearsal(self,rows,revision):
        args=rehearsal_args(rows,revision)
        p.need(self.schemas is not None,"preview_not_initialized")
        schema=self.schemas["preview_dns_changes"]
        props=schema.get("properties",{})
        required=schema.get("required",[])
        p.need(isinstance(required,list) and set(required)<=set(args)<=set(props),
               "preview_argument_schema")
        p.need(all(isinstance(props[k],dict) and props[k].get("type")==typ
                   for k,typ in (("zone","string"),("revision","integer"),
                                 ("remove_ids","array"),("add","array"))),"preview_argument_types")
        return self._invoke("preview_dns_changes",args)


def fqdn(value):
    if not isinstance(value,str):
        return None
    try:
        return value.rstrip(".").encode("idna").decode("ascii").lower()
    except (UnicodeError,ValueError):
        return None

def exact_identity(obj):
    if not isinstance(obj,dict):
        return False
    names=[obj[k] for k in ("zone","name","domain","hostname") if isinstance(obj.get(k),str)]
    return bool(names) and all(fqdn(s)==DOMAIN for s in names)

def page_parts(raw):
    p.need(isinstance(raw,dict),"dns_page_object")
    meta=raw.get("zone") if isinstance(raw.get("zone"),dict) else raw
    p.need(exact_identity(meta),"dns_zone_identity")
    def field(name):
        if name in raw and name in meta:
            p.need(raw[name]==meta[name],"dns_conflicting_fields")
        return raw.get(name,meta.get(name))
    state=field("state")
    status=field("status")
    if state is None:
        state=status
    elif status is not None:
        p.need(state==status,"dns_conflicting_state")
    revision=field("revision")
    published=field("publication_revision")
    p.need(state=="active" and type(revision) is int and revision>=0
           and type(published) is int and published==revision,"dns_revision_unpublished")
    records=field("records")
    p.need(isinstance(records,list) and len(records)<=100
           and all(isinstance(r,dict) for r in records),"dns_records_shape")
    routes=field("routes")
    p.need(isinstance(routes,list),"dns_routes_shape")
    p.need(not routes,"dns_routes_present")
    offset=field("next_offset")
    p.need(offset is None or type(offset) is int,"dns_offset_shape")
    total=field("total")
    p.need(total is None or type(total) is int and 0<=total<=MAX_PAGES*100,"dns_total_shape")
    return revision,records,offset,total

def record_id(row):
    value=row.get("id")
    p.need(isinstance(value,str) and re.fullmatch(r"[A-Za-z0-9_-]{1,128}",value) is not None,"dns_record_id")
    return value

def owner(value):
    # Host67 documents relative owner names, including @ for the apex.
    # A relative name can contain multiple labels (e.g. _acme-challenge.qr).
    # An explicitly absolute owner must end in this exact zone.
    # Never infer the apex or a protected name from an invalid owner.
    if value=="@":
        return DOMAIN
    p.need(isinstance(value,str) and 0<len(value)<=254 and
           not any(c.isspace() or ord(c)<33 or ord(c)==127 for c in value) and
           not any(c in value for c in "/\\@"),"dns_record_owner")
    absolute=value.endswith(".")
    raw=value[:-1] if absolute else value
    p.need(bool(raw) and all(raw.split(".")),"dns_record_owner")
    try:
        labels=[part.encode("idna").decode("ascii").lower() for part in raw.split(".")]
    except (UnicodeError,ValueError):
        raise p.Guard("dns_record_owner") from None
    p.need(all((i==0 and label=="*") or re.fullmatch(r"[a-z0-9_-]{1,63}",label)
               for i,label in enumerate(labels)),"dns_record_owner")
    name=".".join(labels)
    if absolute:
        p.need(name==DOMAIN or name.endswith("."+DOMAIN),"dns_record_owner_outside_zone")
    else:
        name+="."+DOMAIN
    p.need(len(name)<=253,"dns_record_owner")
    return name

def summarize(rows,revision):
    ids=set()
    root=[]
    sub={k:[] for k in PROTECTED}
    for r in rows:
        ident=record_id(r)
        p.need(ident not in ids,"dns_duplicate_record_id")
        ids.add(ident)
        name=owner(r.get("name"))
        typ=r.get("type")
        ttl=r.get("ttl")
        p.need(isinstance(typ,str) and re.fullmatch(r"[A-Z0-9]{1,16}",typ)
               and type(ttl) is int and 0<=ttl<=86400 and isinstance(r.get("value"),str),"dns_record_shape")
        if name==DOMAIN and typ in ("A","AAAA","CNAME","HTTPS","SVCB"):
            root.append(r)
        for k in sub:
            if name==k+"."+DOMAIN and typ in ("A","AAAA","CNAME","HTTPS","SVCB"):
                sub[k].append(r)
    root_ok=(len(root)==1 and root[0]["type"]=="A" and root[0]["value"]==KNOWN_MAIN
             and root[0]["ttl"]==300)
    protected={k:len(items)==1 and items[0]["type"]=="CNAME"
                 and fqdn(items[0]["value"])==fqdn(PROTECTED[k]) for k,items in sub.items()}
    return {"full_zone_read":True,"record_count":len(rows),"revision":revision,
            "publication_revision":revision,"active":True,"routing_absent":True,
            "root_a_matches_reviewed_main_ttl_300":root_ok,
            "protected_cnames_match":protected,
            "api_zone_matches_public_baseline":root_ok and all(protected.values()),
            "zone_backup_verified":False,"root_ssl_verified":False,
            "preview_calls":0,"dns_writes":0,"activation_allowed":False}

def experiment_snapshot(rows,revision,token):
    """Private comparison marker, NOT a restorable zone backup.
    The public repository must never contain the complete record list.
    Use a domain-separated keyed digest so a public log cannot be used to
    guess private TXT values with an unkeyed hash. Compare with the same token.
    """
    base=summarize(rows,revision)
    original=[]
    experiment=[]
    wildcard=False
    for row in rows:
        name=owner(row["name"])
        if name==TEST_HOST or name.endswith("."+TEST_HOST):
            experiment.append(row)
        else:
            original.append(row)
            # Do not claim that a test name is unused if the zone has a wildcard.
            wildcard=wildcard or name.startswith("*.")
    key=hmac.new(token.encode("ascii"),b"HM_HOST67_EDGE_TEST_BASELINE_v1",hashlib.sha256).digest()
    snapshot=json.dumps(sorted(original,key=record_id),sort_keys=True,
                        ensure_ascii=True,separators=(",",":")).encode("ascii")
    marker=hmac.new(key,snapshot,hashlib.sha256).hexdigest()
    permitted={TEST_HOST,"www."+TEST_HOST,"_acme-challenge."+TEST_HOST,
               "_acme-challenge.www."+TEST_HOST}
    return {"test_host":TEST_HOST,"original_record_count":len(original),
            "test_subtree_record_count":len(experiment),
            "test_subtree_absent":not experiment,
            "wildcard_present_outside_test":wildcard,
            "test_subtree_has_only_expected_owners":all(owner(row["name"]) in permitted for row in experiment),
            "non_test_records_marker_v1":marker,
            "test_name_preflight_ok":base["api_zone_matches_public_baseline"]
                 and len(original)==7 and not experiment and not wildcard,
            "zone_backup_verified":False,"activation_allowed":False}

def read_zone(client):
    listing=client.call("list_dns_zones",{})
    log(stage="list_response",shape=shape(listing))
    zones=listing.get("zones")
    p.need(isinstance(zones,list),"dns_list_shape")
    selected=[z for z in zones if exact_identity(z)]
    p.need(len(selected)==1,"dns_list_identity")
    offset=0
    revision=None
    rows=[]
    expected_total=None
    for _ in range(MAX_PAGES):
        raw=client.call("get_dns_zone",{"zone":DOMAIN,"offset":offset})
        # Shape only; no record data or private zone names in logs.
        meta=raw.get("zone") if isinstance(raw.get("zone"),dict) else raw
        sample=raw.get("records",meta.get("records",[]))
        log(stage="zone_response",offset=offset,shape=shape(raw),
            zone_shape=shape(meta),record_shape=shape(sample[0]) if isinstance(sample,list) and sample else {})
        r,batch,next_offset,total=page_parts(raw)
        if revision is None:
            revision=r
            expected_total=total
        p.need(r==revision and total==expected_total,"dns_changed_during_pagination")
        rows.extend(batch)
        if next_offset is None:
            p.need(expected_total is None or len(rows)==expected_total,"dns_incomplete_records")
            report=summarize(rows,revision)
            return rows,revision,report
        p.need(len(batch)>0 and next_offset==offset+len(batch),"dns_offset_progress")
        offset=next_offset
    raise p.Guard("dns_page_limit")

def rehearsal_args(rows,revision):
    baseline=summarize(rows,revision)
    p.need(type(revision) is int and revision>=0 and baseline["api_zone_matches_public_baseline"],
           "preview_baseline_mismatch")
    root=[r for r in rows if owner(r["name"])==DOMAIN and r["type"]=="A"]
    p.need(len(root)==1,"preview_root_count")
    # Hypothetical TTL-only edit. NEVER apply. Keep the actual known IP.
    return {"zone":DOMAIN,"revision":revision,"remove_ids":[record_id(root[0])],
            "add":[{"name":"@","type":"A","ttl":600,"value":KNOWN_MAIN}]}

def inspect(client,*,preview_contract=False,experiment_token=None):
    client.initialize()
    rows,revision,report=read_zone(client)
    if preview_contract:
        rehearsal_args(rows,revision)
        try:
            result=client.rehearsal(rows,revision)
        finally:
            after,rev,check=read_zone(client)
            p.need(rev==revision and sorted(after,key=record_id)==sorted(rows,key=record_id)
                   and check["api_zone_matches_public_baseline"],"preview_zone_changed")
            log(stage="post_preview_read",zone_unchanged=True,record_count=len(after),
                revision=rev,dns_writes=0,activation_allowed=False)
        log(stage="preview_response",shape=shape(result))
        p.need(isinstance(result,dict) and isinstance(result.get("preview_id"),str)
               and bool(result["preview_id"]),"preview_id_not_confirmed")
        report.update(preview_calls=1,preview_contract_rehearsed=True,
                      hypothetical_ttl_only=True,post_preview_zone_unchanged=True,
                      production_failover_diff_verified=False)
    if experiment_token is not None:
        log(stage="edge_test_inventory",**experiment_snapshot(rows,revision,experiment_token))
    log(stage="complete",**report)
    return report

def main():
    p.need(sys.argv[1:] in ([],["--preview-contract"]),"unknown_arguments")
    preview_contract=sys.argv[1:]==["--preview-contract"]
    token=os.environ.get("HM_HOST67_DNS_READ_TOKEN","")
    if not token:
        log(stage="blocked",reason="missing_separate_restricted_token",dns_writes=0,activation_allowed=False)
        return
    client=DNSPreviewMCP(token) if preview_contract else DNSMCP(token)
    inspect(client,preview_contract=preview_contract,experiment_token=token)

if __name__=="__main__":
    try:
        main()
    except p.Guard as exc:
        code=str(exc)
        print("HOST67 DNS STOP: "+(code if re.fullmatch(r"[a-z_]{1,80}",code) else "guard"),flush=True)
        sys.exit(1)
    except Exception:
        print("HOST67 DNS STOP: unexpected_response_or_transport",flush=True)
        sys.exit(1)
