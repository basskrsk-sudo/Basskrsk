"""Read-only release classification for the exact accepted QR runtime.
No cloud writes, token reads, Git fetches, deployment or new health probes.
"""
import hashlib
from pathlib import Path

SERVING_VERSION="d4e77csms5o98cq1og4m"
SERVING_SOURCE="22e884206ade794e41f86464f75afa344d8385ce"
# Git blobs from the successful #115 publication, verified by that release.
RUNTIME={
    "scripts/reserve-auto-router.cjs":"8bbece5d005b89700c3065810e6662d2dd85cec1",
    "scripts/build-emergency-payment.cjs":"637e9dbba9001d426bb630e2d4700b9057a0dd0b",
    "scripts/reserve-cloud-entry.cjs":"dd9442323f809ec2025628e16ff8c0ecf1e1929e",
    "scripts/reserve-flow.cjs":"ddd7542cc4f8f41ca14e57ee54a9239c24c196f3",
    "scripts/reserve-event-journal.cjs":"b4ff50ab4c1c2b00dfbc77adf06cef351374d070",
    "scripts/reserve-ydb-store.cjs":"ae0b3d911e40955dbc5f794a1521d8e72875dfcc",
    "scripts/reserve-notification-outbox.cjs":"e414a2e33365623dac9f9686a7ec0bfba6fd89ba",
    "scripts/reserve-failover-control.cjs":"d097123f142d8814b265abab27195eb88cccba0b",
    "scripts/reserve-failover-max.cjs":"19bc7ae7fd35fb08abd36191cc17a7dfb3480e69",
    "scripts/reserve-qr-redirect.cjs":"0c7b901bd5d4b69573f7cc614cea6a38eaeb8ad9",
    "scripts/reserve-health-observer.cjs":"124ebc970eb3735ddce1be88d0053b62fa0f2126",
    "scripts/reserve-club-max-ingress.cjs":"82382e97fe14288a3bb1939e783145d737d69b98",
    "scripts/reserve-manual-router.cjs":"0879e185c2f9a457f22d3ff33f5348ad5c63a091",
}
OBSERVER="scripts/reserve-health-observer.cjs"

def git_blob(raw):
    return hashlib.sha1(b"blob "+str(len(raw)).encode()+b"\x00"+raw).hexdigest()

def capacity(rows,serving,limit=10):
    """Do not confuse an occupied rollback tag with an unused slot."""
    tags={}
    for v in rows:
        for name in v.get("tags",[]):
            if name in tags:raise ValueError("ambiguous tag inventory")
            tags[name]=v["id"]
    from reserve_auto_stage import LIVE_TAG
    if tags.get(LIVE_TAG)!=serving:raise ValueError("serving tag differs")
    if "$latest" not in tags:raise ValueError("latest missing")
    pinned=any(ident==serving for name,ident in tags.items() if name not in ("$latest",LIVE_TAG))
    free=len(tags)<limit
    return {"servingAlreadyPinned":pinned,"freeTagSlot":free,
            "canPreserveWithoutReplacing":pinned or free,
            "servingIsLatest":tags["$latest"]==serving}

def classify(root,serving,source,capacity_info):
    report={"readOnly":True,"publicationPerformed":False,"automaticPublicationEnabled":False,
            "state":"baseline_unverified","changedRuntimeFiles":[]}
    if serving!=SERVING_VERSION or source!=SERVING_SOURCE or not root:return report
    changed=[]
    try:
        for name,expected in RUNTIME.items():
            f=Path(root)/name
            if f.is_symlink() or not f.is_file() or f.stat().st_size>2000000:
                raise ValueError("runtime input unavailable")
            if git_blob(f.read_bytes())!=expected:changed.append(name)
    except (OSError,ValueError,TypeError):
        report["state"]="source_unavailable"
        return report
    report["changedRuntimeFiles"]=changed
    report["sourceBaselineVerified"]=True
    report["rollbackWithoutReplacement"]=capacity_info.get("canPreserveWithoutReplacing") is True
    if not changed:
        report["state"]="no_runtime_change"
    elif changed!=[OBSERVER]:
        report["state"]="manual_review_runtime_change"
    elif capacity_info.get("canPreserveWithoutReplacing") is not True:
        report["state"]="rollback_capacity_blocked"
    elif capacity_info.get("servingIsLatest") is not True:
        report["state"]="latest_version_review_required"
    else:
        report["state"]="observer_change_review_required"
    # Package-lock/SDK contents and the exact candidate must still be reviewed
    # before any automatic write class can be activated.
    return report
