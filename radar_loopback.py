"""Serve an authenticated local radar loop without replacing tracked files."""
from __future__ import annotations
from datetime import datetime, timezone
from email.utils import formatdate
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from io import BytesIO
import os
from pathlib import Path
import re
import sys
import tempfile
import threading
import time
import zipfile

ROOT = Path(__file__).resolve().parent
if __name__ == "__main__":
    sys.path.insert(0, str(ROOT))
import radar_fetch as fetch
import radar_local as local
from radar_gif import MAX_BYTES, validate_radar_gif

SWITCH = "radar_retirement.json"
ON = b'{"enabled":true,"mode":"pages-v1"}'
OFF = b'{"enabled":false,"mode":"pages-v1"}'
LIFE = 900


def stamp(value):
    return datetime.strptime(value, "%Y-%m-%dT%H:%M:%SZ").replace(tzinfo=timezone.utc).timestamp()


def checked(body, now, record=None):
    if not body:
        return None
    try:
        if record and not local.matches(record, body):
            return None
        validate_radar_gif(body)
        from radar_scan import scan_utc
        scan = stamp(scan_utc(body))
        if record and not scan <= stamp(record["firstSeenUtc"]) <= now:
            return None
        if 0 <= now - scan <= LIFE:
            return scan, body
    except (ValueError, TypeError, KeyError, OverflowError, IndexError):
        pass
    return None


class Viewer:
    def __init__(self, root, cache):
        self.root, self.cache = root, cache
        self.lock = threading.Lock()
        self.best = None
        self.retry = 0.0

    def manifest(self):
        return local.read(self.root / local.MANIFEST, 4096)

    def snapshot(self):
        raw = self.manifest()
        tracked = self.root / local.GIF
        data = local.read(tracked, MAX_BYTES) if tracked.is_file() else None
        if (self.root / ".git").exists():
            sha, oid = local.checkout(self.root, raw)
            if data and local.blob_id(data) != oid:
                raise ValueError("uncommitted radar")
        else:
            sha = None
        return raw, data, sha

    def resolve(self, *, pinned=None, stage=False):
        with self.lock:
            raw, git_body, sha = self.snapshot()
            if pinned and pinned != sha:
                raise ValueError("different source")
            records = fetch.validate_records(raw)
            seen = time.time()
            # A verified fresh Git fallback can be newer than the last linked release.
            linked = any(local.matches(record, git_body or b"") for record in records)
            fallback = checked(git_body, seen) if sha and not linked else None
            options = [fallback] if not stage else []
            for rec in records:
                match = checked(git_body, seen, rec)
                if match:
                    options.append(match)
                    if rec == records[0] or not sha:
                        break
            if sha and not local.matches(records[0], git_body or b""):
                local.safe_path(self.cache)
                if self.cache.resolve().is_relative_to(self.root.resolve()):
                    raise ValueError("cache in checkout")
                if time.monotonic() >= self.retry and 0 <= local.age_seconds(records[0]) <= LIFE:
                    if local.cache_entry(self.cache, "current")[0] != records[0]:
                        self.retry = time.monotonic() + 60
                        local.fill(raw, self.cache, time.monotonic() + (5 if stage else 3),
                                   cold=self.best is None and not any(options))
                for slot in ("current", "previous"):
                    rec, body = local.cache_entry(self.cache, slot)
                    if rec in records:
                        options.append(checked(body, time.time(), rec))
            now = time.time()
            if self.best:
                options.append(self.best)
            valid = [o for o in options if o and 0 <= now - o[0] <= LIFE]
            if not valid:
                raise ValueError("no current loop")
            chosen = max(valid, key=lambda x: x[0])
            if stage and fallback and fallback[0] >= chosen[0]:
                raise ValueError("unlinked newer Git scan")
            if any(o[0] == chosen[0] and o[1] != chosen[1] for o in valid):
                raise ValueError("ambiguous scan")
            if self.best and chosen[0] < self.best[0]:
                raise ValueError("regression")
            if self.snapshot() != (raw, git_body, sha):
                raise ValueError("publication changed")
            if not 0 <= time.time() - chosen[0] <= LIFE:
                raise ValueError("expired")
            self.best = chosen
            return chosen


def state(root):
    p = root / SWITCH
    if not p.exists():
        return False
    mode = local.read(p, 128).strip()
    if mode not in (ON, OFF):
        raise ValueError("unrecognized mode")
    return mode == ON


class Handler(SimpleHTTPRequestHandler):
    def send_head(self):
        root = self.server.viewer.root
        if os.path.normcase(self.translate_path(self.path)) != os.path.normcase(root / local.GIF):
            return super().send_head()
        try:
            if not state(root):
                return super().send_head()
            scan, body = self.server.viewer.resolve()
        except Exception:
            self.send_error(503)
            return None
        self.send_response(200)
        self.send_header("Content-Type", "image/gif")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.send_header("Last-Modified", formatdate(scan, usegmt=True))
        self.end_headers()
        return BytesIO(body)


def stage(staging, source, sha):
    # Only a new unique git archive is writable, never an existing backup.
    base = staging.parent
    for p in (base, staging, source, base / "snapshot.zip", staging / local.GIF):
        local.safe_path(p)
    if (not staging.is_absolute() or not source.is_absolute() or staging != staging.resolve()
            or base.parent != Path(tempfile.gettempdir()).resolve()
            or not re.fullmatch("kmem-backup-[a-f0-9]{32}", base.name) or staging.name != "snapshot"
            or staging.is_relative_to(source) or source.is_relative_to(staging)
            or (staging / ".git").exists() or not (source / ".git").exists()
            or not re.fullmatch("[a-f0-9]{40}", sha)):
        raise ValueError("unapproved staging root")
    with zipfile.ZipFile(base / "snapshot.zip", "r") as archive:
        if archive.comment != sha.encode("ascii"):
            raise ValueError("unexpected archive")
    if not state(staging) or not state(source):
        raise ValueError("staging switch")
    target = staging / local.GIF
    before = local.read(target, MAX_BYTES)
    raw = local.read(staging / local.MANIFEST, 4096)
    def unchanged():
        return (target.stat().st_nlink == 1 and state(staging) and state(source)
                and local.read(target, MAX_BYTES) == before
                and local.read(staging / local.MANIFEST, 4096) == raw
                and local.read(source / local.MANIFEST, 4096).replace(b"\r\n", b"\n") == raw
                and local.checkout(source, raw, sha)[1] == local.blob_id(before))
    if not unchanged():
        raise ValueError("not the pinned archive")
    stamp, body = Viewer(source, base / "radar-cache").resolve(pinned=sha, stage=True)
    if not unchanged() or not 0 <= time.time() - stamp <= LIFE:
        raise ValueError("source moved")
    if body != before:
        local.atomic(target, body, guard=unchanged, stamp=stamp)
    if local.read(target, MAX_BYTES) != body:
        raise ValueError("staging validation failed")


def main(argv):
    sys.path.insert(0, str(ROOT / ".github/kmem/scan-history"))
    if len(argv) == 4 and argv[0] == "--stage":
        stage(Path(argv[1]), Path(argv[2]), argv[3])
        return
    if argv != ["--serve"] or Path.cwd().resolve() != ROOT:
        raise ValueError("unexpected invocation")
    from updater_git import default_runtime_root
    cache = default_runtime_root().parent / "radar-loopback-v1"
    with ThreadingHTTPServer(("127.0.0.1", 8765), Handler) as server:
        server.viewer = Viewer(ROOT, cache)
        server.serve_forever()


if __name__ == "__main__":
    main(sys.argv[1:])
