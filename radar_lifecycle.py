"""Optional, bounded retention for explicitly disposable owner-generated radar transfers."""
from __future__ import annotations

from datetime import datetime, timezone
import json
from pathlib import Path
import re
import tempfile
import time
import radar_local as local
import radar_shadow as api

SWITCH = "radar_qualification.json"
PERMIT = b'{"enabled":true,"mode":"pages-v1"}'
EXPIRY = "radar_expiry.json"
OPT_IN = b'{"enabled":true,"policy":"KMEM-TEMP-V1"}'
LABEL = "KMEM-TEMP-V1-"
OWNER = "btenner1013"
FROM = 1798666500  # 2026-12-30 21:35 UTC. No earlier object can be eligible.
MIN_AGE = 35*60
# Respect the original repository's hard inventory caps. Protect the latest
# three temporary uploads even when two validated prior anchors are older.
KEEP = 3


def check(ok):
    if not ok:
        raise ValueError("radar retention hold")


def switched(scratch):
    return local.read(scratch.path/SWITCH, 128).strip() == PERMIT


def expiry(scratch):
    flag = scratch.path/EXPIRY
    return flag.is_file() and local.read(flag, 128).strip() == OPT_IN


def label(lease_sha):
    check(re.fullmatch("[a-f0-9]{40}", lease_sha))
    return LABEL+lease_sha


def timestamp(stamp):
    check(re.fullmatch(r"20\d\d-\d\d-\d\dT\d\d:\d\d:\d\dZ", stamp))
    return datetime.strptime(stamp,"%Y-%m-%dT%H:%M:%SZ").replace(tzinfo=timezone.utc).timestamp()


def anchor(a,record):
    return (api.verified_asset(a) and record["assetId"] == a["id"]
            and record["bytes"] == a["size"]
            and a["name"] == "radar-"+record["sha256"]+".gif")


def _identity(a):
    value = a.get("label") or ""
    return (isinstance(value,str) and re.fullmatch(LABEL+"[a-f0-9]{40}",value)
            and api.verified_asset(a) and a.get("uploader",{}).get("login")==OWNER
            and a.get("url")==f"https://api.github.com/{api.PREFIX}/assets/{a['id']}"
            and a.get("browser_download_url")==
                f"https://github.com/{api.REPOSITORY}/releases/download/{api.TAG}/{a['name']}"
            and FROM <= timestamp(a["created_at"]) <= timestamp(a["updated_at"])
            and timestamp(a["updated_at"])-timestamp(a["created_at"]) <= 120)


def owned(a):
    # Expiry continues to use the original strict clock check plus MIN_AGE.
    return _identity(a) and timestamp(a["updated_at"]) <= time.time()+2


def uploaded(a,lease_sha,first_seen):
    # The GitHub server and the already clock-checked owner are different
    # clocks. Bound admission by the updater's existing maximum skew. Never
    # copy either server timestamp into the weather or radar receipt.
    return (_identity(a) and a["label"]==label(lease_sha)
            and timestamp(first_seen)-30 <= timestamp(a["created_at"])
            and timestamp(a["updated_at"]) <= time.time()+30)


def victim(assets,prior):
    # Unmarked files, old pilots, prior dual trials, and the latest three
    # objects never participate in expiry. An orphan must pass the same proof.
    if len(prior)!=2 or not all(any(anchor(a,r) for a in assets) for r in prior):
        return None
    temp=sorted((a for a in assets if owned(a)),key=lambda a:(a["created_at"],a["id"]))
    for a in temp[:-KEEP]:
        if (time.time()-timestamp(a["updated_at"]) >= MIN_AGE
                and a["created_at"] < prior[-1]["firstSeenUtc"]
                and all(a["id"]!=x["assetId"] and a["name"]!="radar-"+x["sha256"]+".gif" for x in prior)):
            return a
    return None


def git_evidence(co,owner,target,prior,deadline):
    # No network, no optional locks, no replacements. A short local history is
    # a reason to preserve an asset, not a reason to match on its filename.
    def git(*args):
        return api._run(["git","--no-optional-locks","--no-replace-objects",*args],
                        co.repo.repo_dir,deadline)
    sha=target["label"][len(LABEL):]
    check(label(sha)==target["label"])
    history=git("rev-list","--first-parent","--max-count=240",owner.lease_sha).decode().splitlines()
    check(history[0]==owner.lease_sha and sha in history[1:])
    check(git("show",sha+":"+SWITCH).strip()==PERMIT)
    lease=json.loads(git("show",sha+":updater_lease.json"))
    check(lease["state"]=="ACTIVE" and lease["owner"] in ("PRIMARY","BACKUP"))
    check(timestamp(lease["acquiredUtc"]) <= timestamp(target["created_at"]) < timestamp(lease["expiresUtc"]))
    # Even if an asset is orphaned by a missed push, the non-rewritten
    # originally owning lease must be a real ancestor of the current owner.
    import radar_fetch
    check(radar_fetch.validate_records(git("show",owner.lease_sha+":radar_manifest.json"))==prior)


def expire_one(co,owner,assets,prior,deadline):
    # Scope is fixed to ONE verified temporary asset. Never delete by name,
    # never remove or replace the release, history, a pilot or an anchor.
    if not expiry(owner.scratch):
        return None
    target=victim(assets,prior)
    if not target:
        return None
    git_evidence(co,owner,target,prior,deadline)
    # Recheck asset identity and remote head immediately before expiry.
    path=f"{api.PREFIX}/assets/{target['id']}"
    current=api._api(path,co.runtime_root,deadline)
    check(owned(current) and all(current[k]==target[k] for k in
            ("id","label","name","size","digest","created_at","updated_at")))
    tip=api._api("repos/"+api.REPOSITORY+"/git/ref/heads/main",co.runtime_root,deadline)
    check(tip["object"]["sha"]==owner.lease_sha and tip["object"]["type"]=="commit")
    check(switched(owner.scratch) and expiry(owner.scratch)
          and timestamp(owner.lease["expiresUtc"])-time.time()>100 and time.monotonic()+1<deadline)
    check(api._run([str(api.GH),"api","--method","DELETE",path],co.runtime_root,deadline)==b"")
    return target["id"]


def upload(body,name,lease_sha,directory,deadline):
    check(api.asset_name(body)==name)
    # GitHub's asset label is independent of its public, digest-bound URL.
    with tempfile.TemporaryDirectory(dir=directory,prefix="radar-temp-v1-") as tmp:
        path=Path(tmp).resolve()/name
        with path.open("xb") as stream:
            stream.write(body)
        # GH splits filename#label. Keep Windows directory names (including
        # any literal '#') outside that argument.
        api._run([str(api.GH),"release","upload",api.TAG,name+"#"+label(lease_sha),
                  "--repo",api.REPOSITORY],path.parent,deadline)
