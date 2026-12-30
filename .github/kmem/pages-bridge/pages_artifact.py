"""Offline candidate for the single Pages writer. No network, deploy, change of refs or publisher."""
from __future__ import annotations
from dataclasses import dataclass,asdict
from datetime import datetime, timezone
from pathlib import Path
import sys,io,tarfile,json
base=Path(__file__).resolve().parent.parent
sys.path[:0]=[str(base/n) for n in ('pages-lab','cold-browser','scan-history')]
from assemble import Snapshot, Asset, PUBLIC_DATA, PUBLIC_PATHS, parse, instant, entries, digest, require, canonical, GIF
from compat_heartbeat import build,receipt
HOST='host_status.json'
ORIGINAL='d215646ffd37e260952881216458059779cd2327b551c8161a032b8fbb55f22a'
PATCHED='e0851f66782712fcfb4e0de152dee2f6defe21cf9cc32dfa5fb84b667216af01'
LIFE=900

@dataclass(frozen=True)
class Accepted:
    record:Asset
    scan:str
    body:bytes
    from_git:bool=False
    def pin(self):
        pin=receipt(asdict(self.record),self.body,dict(sha256=self.record.sha256,observedUtc=self.scan))
        # The launcher can show the exact same pixels. A Git fallback cannot
        # prove release delivery to the next lease owner.
        if self.from_git:pin['deliveredBy']='git'
        return pin

@dataclass(frozen=True)
class Tracked:
    scan:str
    body:bytes
    def pin(self):
        return dict(sha256=digest(self.body),bytes=len(self.body),observedUtc=self.scan,source="tracked-scan")

@dataclass(frozen=True)
class Output:
    source:Snapshot
    previous:Accepted|None
    selected:Accepted|Tracked|None
    reason:str
    def public(self):
        payload=dict(self.source.files)
        require(set(payload)==PUBLIC_PATHS,'catalog drift')
        # Ordinary code releases may update the Board outside the verified
        # insertion points. build() requires each matched section exactly once.
        reference=digest(payload['index.html'])==ORIGINAL
        payload['index.html']=build(payload['index.html'],same_path=True)
        if reference:require(digest(payload['index.html'])==PATCHED,'unexpected viewer patch')
        host=parse(payload[HOST])
        require('radarReceipt' not in host,'unexpected existing delivery record')
        if self.selected:
            payload[GIF]=self.selected.body
            host['radarReceipt']=self.selected.pin()
            payload[HOST]=canonical(host)
            check=parse(payload[HOST])
            require(check.pop('radarReceipt')==self.selected.pin() and check==parse(self.source.files[HOST]),'heartbeat drift')
        return payload
    def archive(self,at,tip,last):
        # The caller must supply authenticated main and latest persisted receipt, under one writer.
        require(tip==self.source.tip and last==self.previous,'a newer deployment won')
        require(at>=self.source.completed,'future publication')
        if self.selected:require(fresh(self.selected,at),'expired before promotion')
        files=self.public()
        tar=io.BytesIO()
        with tarfile.open(fileobj=tar,mode='w',format=tarfile.USTAR_FORMAT) as pack:
            for name,body in sorted(files.items()):
                item=tarfile.TarInfo(name)
                item.size,item.mode,item.mtime=len(body),0o644,0
                pack.addfile(item,io.BytesIO(body))
        tar.seek(0)
        with tarfile.open(fileobj=tar,mode='r:') as check:
            require(check.getnames()==sorted(files),'archive path mismatch')
            for entry in check:
                require(entry.isfile() and check.extractfile(entry).read()==files[entry.name],'bad archive')
        return tar.getvalue()

def fresh(item,at):
    if isinstance(item,Tracked):
        return 0<=(at-instant(item.scan)).total_seconds()<=LIFE
    return instant(item.scan)<=item.record.seen<=at and (at-instant(item.scan)).total_seconds()<=LIFE

def scan_from_pixels(body):
    from radar_scan import scan_utc
    return scan_utc(body)

def select(source,assets,at,last=None,*,scan=scan_from_pixels,tracked_sha=None):
    """Input assets must already have passed the downloader's ID and release checks.
    No tracked fallback. In dual mode require current publication parity before use.
    """
    require(at>=source.completed,'future source')
    notes=[]
    try:
        records=entries(source.manifest,source.completed)
    except (ValueError,TypeError,KeyError,OverflowError,RecursionError):
        records=()
        notes.append('invalid manifest')
    if tracked_sha is not None and (not records or tracked_sha!=records[0].sha256):
        # Freeze proof only. A dual publication with diverged bytes cannot authorize the switch.
        records=()
        notes.append('dual parity failed')
    options=[(r,assets.get(r.assetId),'current' if i==0 else 'previous') for i,r in enumerate(records)]
    if last:
        options.append((last.record,last.body,'verified local copy'))
    for record,body,reason in options:
        if last and record!=last.record and (record.seen<=last.record.seen or record.sha256==last.record.sha256
                                               or record.assetId==last.record.assetId):
            notes.append('prior authority')
            continue
        if not record.checked(body):
            notes.append('missing or invalid')
            continue
        try:
            label=scan(body)
            if not label or not label.endswith(':00Z'):
                raise ValueError('ambiguous minute')
            selected=Accepted(record,label,body)
            selected.pin()
            if not fresh(selected,at):
                raise ValueError('expired')
            if last and ((record==last.record and label!=last.scan) or
                         (record!=last.record and instant(label)<=instant(last.scan))):
                raise ValueError('regressed scan')
        except (ValueError,TypeError,AttributeError,OverflowError,IndexError):
            notes.append('unknown, expired or regressed scan')
            continue
        return Output(source,last,selected,reason)
    # Preserve the weather publication. Existing clients keep their own warm last-good copy.
    return Output(source,last,None,'unavailable / '+', '.join(notes))
