"""Offline Pages assembly from reviewed immutable inputs. No Git, network, or deployment API."""
from dataclasses import dataclass
from datetime import datetime
from hashlib import sha256
from pathlib import Path
from types import MappingProxyType
import io
import json
import re
import tarfile

from radar_gif import MAX_BYTES, validate_radar_gif

HERE = Path(__file__).resolve().parent
PUBLIC_DATA = frozenset({
    "atis_history.json", "bwc_history.json", "host_health_history.json", "host_status.json",
    "manual_alert.json", "taf_current.json", "updater_lease.json", "weather.json"
})
SOURCE_ONLY = "radar_manifest.json"
GIF = "radar.gif"
SHA = re.compile("[0-9a-f]{64}")
UTC = re.compile(r"\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,6})?Z")


def digest(blob):
    return sha256(blob).hexdigest()


def require(value, message):
    if not value:
        raise ValueError(message)


_names = (HERE / "public-paths.txt").read_text(encoding="utf8")
require(digest(_names.encode("utf8")) == "0f0409359ed99384bdd30710169ff69efca3cc331dfb40e5459e363b6704f70d",
        "unreviewed allowlist")
PUBLIC_PATHS = frozenset(_names.splitlines())


def instant(text):
    require(isinstance(text, str) and UTC.fullmatch(text), "expected UTC ISO instant")
    return datetime.fromisoformat(text.replace("Z", "+00:00"))


def canonical(value):
    return json.dumps(value, sort_keys=True, separators=(",", ":")).encode("ascii")


def unique(pairs):
    result = dict(pairs)
    require(len(result) == len(pairs), "duplicate key")
    return result


def parse(data):
    return json.loads(data, object_pairs_hook=unique)


def public_bytes(root, approved):
    """Read only exact agreed paths. Never enumerate a checkout or take radar.gif from it."""
    root = Path(root)
    require(root.is_dir() and not root.is_symlink() and not getattr(root, "is_junction", lambda: False)(), "unsafe root")
    result = {}
    checked = set()
    for name, expected in sorted(approved.items()):
        require(name in PUBLIC_PATHS, "unapproved path")
        require(all(re.fullmatch(r"[a-zA-Z0-9_-][a-zA-Z0-9._-]*", s) and not s.endswith(".")
                    for s in name.split("/")), "unsafe path")
        parts = name.split("/")
        allowed = (name in PUBLIC_DATA or
                   len(parts) == 1 and name.endswith((".js", ".css", ".html")) or
                   len(parts) > 1 and parts[0] in {"regulatory-library", "vendor"})
        require(allowed and not re.search(r"(\.(?:exe|py|ps1|bat|cmd|apk|env|zip|log|map|pem|key|p12|ini|config|bak|test.js|spec.js)$|(?:^|/)(?:tests?|secrets?|credentials?)(?:[./_-]|$))", name, re.I), "unapproved path")
        path = root
        for part in parts:
            path /= part
            if path in checked:
                continue
            require(not path.is_symlink() and not getattr(path, "is_junction", lambda: False)(), "link")
            checked.add(path)
        require(path.is_file() and path.stat().st_nlink == 1, "not plain file")
        data = path.read_bytes()
        require(digest(data) == expected, "content not pinned: " + name)
        result[name] = data
    return result


@dataclass(frozen=True)
class Asset:
    sha256: str
    bytes: int
    firstSeenUtc: str
    assetId: int

    @property
    def seen(self):
        return instant(self.firstSeenUtc)

    @classmethod
    def decode(cls, value, cutoff):
        require(type(value) is dict and set(value) == set(cls.__annotations__), "asset fields")
        asset = cls(**value)
        require(type(asset.sha256) is str and SHA.fullmatch(asset.sha256), "digest")
        require(type(asset.bytes) is int and 1000 <= asset.bytes <= MAX_BYTES, "length")
        require(type(asset.assetId) is int and 0 < asset.assetId < 2**63, "asset ID")
        require(asset.seen <= cutoff, "receipt later than publication")
        return asset

    def checked(self, data):
        if type(data) is not bytes or len(data) != self.bytes or digest(data) != self.sha256:
            return False
        try:
            validate_radar_gif(data)
        except ValueError:
            return False
        return True


def entries(data, cutoff):
    require(len(data) <= 2048, "oversized manifest")
    record = parse(data)
    require(type(record) is dict and set(record) == {"schemaVersion", "current", "previous"}, "fields")
    require(type(record["schemaVersion"]) is int and record["schemaVersion"] == 1, "schema")
    current = Asset.decode(record["current"], cutoff)
    if record["previous"] is None:
        return (current,)
    prior = Asset.decode(record["previous"], cutoff)
    require(prior.seen < current.seen and prior.sha256 != current.sha256 and
            prior.assetId != current.assetId, "duplicate or out-of-order history")
    return current, prior


@dataclass(frozen=True)
class Snapshot:
    tip: str
    files: object
    manifest: bytes
    completed: datetime
    publication: str
    content: str

    @classmethod
    def capture(cls, tip, files, approved, manifest):
        # approved is an independently checked release catalog, never an untrusted directory listing.
        require(re.fullmatch("[0-9a-f]{40}", tip), "tip")
        require(set(files) <= PUBLIC_PATHS, "unapproved path")
        require(PUBLIC_DATA | {"index.html"} <= set(files), "incomplete publication")
        require(GIF not in files and SOURCE_ONLY not in files and type(manifest) is bytes, "source boundary")
        pins = {name: digest(data) for name, data in files.items()}
        require(pins == approved, "unexpected content")
        data = {name: parse(files[name]) for name in PUBLIC_DATA}
        host, lease = data["host_status.json"], data["updater_lease.json"]
        require(lease["state"] == "RELEASED" and lease["owner"] == host["activeRole"]
                and host["activeRole"] in ("PRIMARY", "BACKUP") and host["updateStatus"] == "OK",
                "unaccepted publisher")
        completed = instant(host["runCompletedUtc"])
        require(instant(host["runStartedUtc"]) <= instant(lease["acquiredUtc"]) <=
                instant(lease["releasedUtc"]) == completed, "publication mismatch")
        require(data["atis_history.json"]["retentionHours"] == 720, "ATIS retention")
        required = {k: pins[k] for k in PUBLIC_DATA - {"manual_alert.json"}}
        required[SOURCE_ONLY] = digest(manifest)
        return cls(tip, MappingProxyType(dict(files)), manifest, completed, digest(canonical(required)),
                   digest(canonical({**pins, SOURCE_ONLY: digest(manifest)})))


@dataclass(frozen=True)
class Build:
    source: Snapshot
    prior_receipt: int
    selected: Asset | None
    image: bytes | None
    reason: str

    def files(self):
        result = dict(self.source.files)
        if self.image is not None:
            require(self.selected is not None and self.selected.checked(self.image), "broken build")
            result[GIF] = self.image
        else:
            require(self.selected is None, "missing build asset")
        return result


class Queue:
    """One in-memory serial promoter. Callers must supply authenticated append-only main events."""
    def __init__(self):
        self.head = self.source = self.served = self.last_good = self.persisted = None
        self.receipt = 0
        self.known = {}
        self.by_id = {}
        self.refs = ()
        self.error = None
        self.high = None

    def advance(self, parent, tip, event, source=None):
        require(self.head == parent and tip != parent and re.fullmatch("[0-9a-f]{40}", tip), "non-forward head")
        if event == "lease":
            require(self.source and source is None, "lease cannot authorize a build")
            self.head = tip
            return
        require(source and source.tip == tip, "wrong source")
        if event == "site":
            require(self.source and source.publication == self.source.publication,
                    "site-only changes must preserve publication")
        else:
            require(event == "weather" and (not self.source or source.completed > self.source.completed),
                    "weather did not advance")
            self.error = None
            try:
                refs = entries(source.manifest, source.completed)
                for entry in refs:
                    require(self.known.get(entry.sha256, entry) == entry, "changed age or ID")
                    require(self.by_id.get(entry.assetId, entry) == entry, "ID collision")
                require(not self.high or refs[0] == self.high or refs[0].seen > self.high.seen, "regressed radar")
            except (ValueError, TypeError, RecursionError) as error:
                self.refs, self.error = (), str(error)
            else:
                self.refs, self.high = refs, refs[0]
                for entry in refs:
                    self.known[entry.sha256] = self.by_id[entry.assetId] = entry
        self.head, self.source = tip, source

    def build(self, assets):
        require(self.source, "no accepted publication")
        choices = [(ref, assets.get(ref.assetId), "current" if i == 0 else "previous")
                   for i, ref in enumerate(self.refs)]
        if self.last_good:
            choices += [(self.last_good, self.persisted, "verified served copy"),
                        (self.last_good, assets.get(self.last_good.assetId), "verified served ID")]
        for entry, data, reason in sorted(choices, key=lambda choice: choice[0].seen, reverse=True):
            if self.last_good and entry != self.last_good and entry.seen <= self.last_good.seen:
                continue
            if entry.checked(data):
                return Build(self.source, self.receipt, entry, data, reason)
        return Build(self.source, self.receipt, None, None, "unavailable")

    def promote(self, build):
        # Model the final authoritative reread and atomic compare-and-swap. No I/O here.
        if build.source is not self.source or build.prior_receipt != self.receipt:
            return False
        if build.selected:
            if build.selected not in self.refs and build.selected != self.last_good:
                return False
            if self.last_good and build.selected != self.last_good and build.selected.seen <= self.last_good.seen:
                return False
        if self.served and self.served.source.content == build.source.content:
            if not build.selected or (self.served.selected and build.selected.seen <= self.served.selected.seen):
                return False
        build.files()
        self.receipt += 1
        self.served = build
        if build.selected:
            self.last_good, self.persisted = build.selected, build.image
        return True


def package(build):
    """Deterministic, flat-root Pages tar. Round-trip each entry before measuring."""
    files = build.files()
    buf = io.BytesIO()
    with tarfile.open(fileobj=buf, mode="w", format=tarfile.USTAR_FORMAT) as archive:
        for name, data in sorted(files.items()):
            item = tarfile.TarInfo(name)
            item.size, item.mode, item.mtime = len(data), 0o644, 0
            archive.addfile(item, io.BytesIO(data))
    buf.seek(0)
    with tarfile.open(fileobj=buf, mode="r:") as archive:
        require(archive.getnames() == sorted(files), "tar catalog")
        for item in archive:
            require(item.isfile() and archive.extractfile(item).read() == files[item.name], "tar data")
    return buf.getvalue()
