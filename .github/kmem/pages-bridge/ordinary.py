"""Pages dual-writer qualification. Reads GitHub only when running under the public main push workflow."""
from pathlib import Path
import os, sys, re, json, subprocess, time, hashlib
from datetime import datetime, timezone
from dataclasses import asdict
here = Path(__file__).resolve().parent
sys.path.insert(0,str(here))
from pages_artifact import (Snapshot, PUBLIC_DATA, PUBLIC_PATHS, HOST, GIF, parse, entries, select,
                            scan_from_pixels, digest, require, instant, LIFE)
from assemble import SOURCE_ONLY
REPO="btenner1013/kmem-ops-board"
TAG="kmem-radar-pilot-v1"
RELEASE=504325424
TARGET="9c9da929be3fb38d8d58281ae22c84854b3917dc"
MIN_GUARD=60
MAX_PUBLIC=100*1024**2
LEASE="updater_lease.json"

def publication(tip, git, blob, root):
    # Match the exact Git tree. Reject untracked additions, symlinks and substitutions.
    require(re.fullmatch("[a-f0-9]{40}",tip),"tip")
    listing=git("ls-tree","-rz",tip,"--",*sorted(PUBLIC_PATHS),GIF,SOURCE_ONLY).split(b"\0")
    files={}
    total=0
    for line in filter(None,listing):
        attrs,name=line.split(b"\t")
        mode,kind,oid=attrs.split()
        name=name.decode("ascii")
        require(mode in (b"100644",b"100755") and kind==b"blob" and name not in files,"unsafe Git entry")
        require(name in PUBLIC_PATHS or name in (GIF,SOURCE_ONLY),"unreviewed path")
        b=blob(tip,name) if root is None else read_checkout(root,name)
        total+=len(b)
        require(total<=MAX_PUBLIC and hashlib.sha1(b"blob "+str(len(b)).encode()+b"\0"+b).hexdigest().encode()==oid,
                "release content differs from approved tree")
        files[name]=b
    manifest=files.pop(SOURCE_ONLY)
    tracked=files.pop(GIF)
    require(set(files)==PUBLIC_PATHS,"missing release files")
    source=Snapshot.capture(tip,files,{k:digest(v) for k,v in files.items()},manifest)
    host=parse(files[HOST])
    lease=parse(files[LEASE])
    parent=host["publishBaseSha"]
    require(re.fullmatch("[a-f0-9]{40}",parent),"parent")
    def commit(ref):return git("rev-parse",ref).decode().strip()
    # Permit code or manual-alert changes above an accepted weather publication.
    published=git("log","-1","--format=%H",tip,"--",HOST).decode().strip()
    require(re.fullmatch("[a-f0-9]{40}",published) and commit(published+"^")==parent,"unverified publisher")
    live=parse(blob(parent,LEASE))
    require(live["state"]=="ACTIVE" and all(live[k]==lease[k] for k in ("leaseId","owner","acquiredUtc","baseSha"))
            and instant(live["expiresUtc"])>=source.completed and commit(parent+"^")==lease["baseSha"],"lease mismatch")
    require(host["heartbeatUtc"]==host["runCompletedUtc"]==host["lastSuccessfulUpdateUtc"],"heartbeat mismatch")
    immutable=(PUBLIC_DATA-{"manual_alert.json"})|{GIF,SOURCE_ONLY}
    if tip!=published:
        require(not git("diff","--name-only",published,tip,"--",*sorted(immutable)).strip(),"unowned weather change")
    return source,tracked,blob(parent,SOURCE_ONLY),blob(parent,GIF)

def read_checkout(root,name):
    p=root
    for n in name.split("/"):
        p=p/n
        require(not p.is_symlink(),"link")
    require(p.is_file() and p.stat().st_nlink==1 and p.stat().st_size<=64*1024**2,"nonregular")
    return p.read_bytes()

def qualifies(release,rec):
    if not isinstance(release,dict):return False
    assets=release.get("assets")
    if not (release.get("id")==RELEASE and release.get("tag_name")==TAG and
            release.get("target_commitish")==TARGET and release.get("draft") is False
            and release.get("prerelease") is True and isinstance(assets,list) and 2<=len(assets)<=24):
        return False
    name="radar-"+rec.sha256+".gif"
    hits=[a for a in assets if isinstance(a,dict) and (a.get("id")==rec.assetId or a.get("name")==name)]
    if len(hits)!=1:return False
    asset=hits[0]
    return all(asset.get(k)==v for k,v in dict(id=rec.assetId,name=name,size=rec.bytes,
                       digest="sha256:"+rec.sha256,state="uploaded").items())

def package(pub,at,release,reader,*,retire=False):
    """One current asset, then at most one protected predecessor. Git stays authoritative during dual delivery."""
    from pages_artifact import Accepted, Output, Tracked
    from radar_gif import validate_radar_gif
    source,tracked,before,old=pub
    require(at>=source.completed,"future publication")
    def good(label):
        return label and 0 <= (at-instant(label)).total_seconds() <= LIFE-MIN_GUARD
    def check_git(data):
        try:
            validate_radar_gif(data)
            return scan_from_pixels(data)
        except (ValueError,TypeError,OverflowError,IndexError):
            return None
    def records(data):
        try:return entries(data,source.completed)
        except (ValueError,KeyError,TypeError,OverflowError,RecursionError):return ()
    def result(item,reason):return Output(source,None,item,reason),reason
    oldscan=check_git(old)
    scan=oldscan if old==tracked else check_git(tracked)
    active=records(source.manifest)
    prior=records(before)
    advanced=active and prior and active[0]!=prior[0]
    chain=(active and prior and (active==prior or
            (advanced and len(active)==2 and active[1]==prior[0] and
             active[0].seen>=instant(parse(source.files[HOST])["runStartedUtc"]))))
    aligned=chain and active[0].checked(tracked)
    frozen=retire and tracked==old and not aligned and not (good(scan) and active and instant(scan)>active[0].seen)
    blocked=False
    def get(rec):
        nonlocal blocked
        if blocked:return None
        if not qualifies(release,rec):
            print("Radar release metadata missing or mismatched",rec.assetId)
            return None
        if (at-rec.seen).total_seconds()>LIFE:
            print("Radar receipt expired",rec.assetId)
            return None
        try:body=reader(rec)
        except (ValueError,TimeoutError,OSError,subprocess.SubprocessError) as exc:
            print("Radar delivery interrupted",rec.assetId,type(exc).__name__)
            blocked=True
            return None
        if isinstance(body,bytes) and body.startswith(b"HOLD "):
            print("Radar delivery throttled",rec.assetId)
            blocked=True
            return None
        if not rec.checked(body):
            print("Radar asset missing or invalid",rec.assetId)
            return None
        label=scan_from_pixels(body)
        if good(label) and instant(label)<=rec.seen:return Accepted(rec,label,body)
        print("Invalid or expired radar scan",rec.assetId)
        return None
    if chain and ((aligned and good(scan)) or frozen):
        current=get(active[0])
        if current and (not oldscan or current.scan>oldscan or
                        (current.scan==oldscan and current.body==old)):
            return result(current,"verified release")
        if aligned and good(scan) and instant(scan)<=active[0].seen and (not oldscan or scan>oldscan or tracked==old):
            return result(Accepted(active[0],scan,tracked,from_git=True),"verified Git rollback")
        if frozen and len(active)==2:
            previous=get(active[1])
            if previous and (not oldscan or previous.scan>oldscan or previous.body==old):
                return result(previous,"verified previous")
    # No delivery timestamp may stand in for a scan. A fresh independent Git
    # update can outlive a pilot, failed transfer, lost response or kill switch.
    if good(scan) and (not oldscan or scan>oldscan or tracked==old) and not frozen:
        return result(Tracked(scan,tracked),"tracked scan")
    if good(oldscan) and prior and prior[0].checked(old) and instant(oldscan)<=prior[0].seen:
        return result(Accepted(prior[0],oldscan,old,from_git=True),"prior original receipt")
    return result(None,"weather only")

def same_or_lease(sha,tip):
    if tip.get("sha")==sha:return True
    parents=tip.get("parents",[])
    return (len(parents)==1 and parents[0].get("sha")==sha and len(tip.get("files",[]))==1
            and tip["files"][0].get("filename")==LEASE and tip["files"][0].get("status")=="modified")

def trusted(event,sha,current,site):
    r=event["repository"]
    return (event.get("ref")=="refs/heads/main" and event.get("after")==sha==current and
            event.get("forced") is False and event.get("deleted") is False and
            r.get("full_name")==REPO and r.get("private") is False and r.get("visibility")=="public"
            and site.get("public") is True and site.get("build_type")=="workflow" and
            site.get("html_url")=="https://btenner1013.github.io/kmem-ops-board/")

def runner():
    now=lambda:datetime.now(timezone.utc)
    env=os.environ
    require(env.get("GITHUB_ACTIONS")=="true" and env.get("GITHUB_EVENT_NAME")=="push"
            and env.get("GITHUB_REPOSITORY")==REPO and env.get("RUNNER_OS")=="Linux","not hosted push")
    event=parse(Path(env["GITHUB_EVENT_PATH"]).read_bytes())
    sha=env["GITHUB_SHA"]
    api=lambda part:parse(subprocess.check_output(["gh","api","repos/"+REPO+"/"+part],timeout=9))
    def emit(**fields):
        with open(env["GITHUB_OUTPUT"],"a",encoding="utf8") as f:
            for key,value in fields.items():print(key+"="+str(value),file=f)
    def same():
        return (trusted(event,sha,sha,api("pages")) and same_or_lease(sha,api("commits/main")))
    if not same():
        emit(ready="no")
        return
    git=lambda *args:subprocess.check_output(["git","--no-lazy-fetch","--no-replace-objects",*args],timeout=20)
    require(git("rev-parse","HEAD").decode().strip()==sha,"wrong checkout")
    root=Path.cwd()
    pub=publication(sha,git,lambda rev,name:git("show",rev+":"+name),root)
    sys.path.append(str(root))
    from radar_fetch import read_asset
    try:release=api("releases/tags/"+TAG)
    except (ValueError,OSError,subprocess.SubprocessError):release=None
    deadline=time.monotonic()+7
    switch=root/"radar_retirement.json"
    retire=(switch.is_file() and not switch.is_symlink() and
            switch.read_bytes().strip()==b'{"enabled":true,"mode":"pages-v1"}')
    out,reason=package(pub,now(),release,lambda record:read_asset(asdict(record),deadline),retire=retire)
    package_dir=Path(env["RUNNER_TEMP"])/"kmem-public"
    package_dir.mkdir(exist_ok=False)
    files=out.public()
    require(sum(map(len,files.values()))<=MAX_PUBLIC,"unexpected artifact size")
    for key,value in files.items():
        location=package_dir/key
        location.parent.mkdir(parents=True,exist_ok=True)
        with location.open("xb") as f:f.write(value)
    expiry=int(instant(out.selected.scan).timestamp())+LIFE if out.selected else 0
    print(json.dumps(dict(sha=sha,route=reason,count=len(files),
                          receipt=out.selected.pin() if out.selected else None)))
    emit(ready="yes" if same() else "no",expiry=expiry)
if __name__=="__main__":runner()
