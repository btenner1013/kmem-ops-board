"""Materialize only the exact pinned radar loop or its approved previous loop."""
from __future__ import annotations

import hashlib
import json
import logging
import os
from pathlib import Path
import re
import stat
import subprocess
import tempfile
import time
from datetime import datetime, timezone

from radar_gif import MAX_BYTES, validate_radar_gif

LOG = logging.getLogger("kmem-updater.radar")
REMOTE = "github.com/btenner1013/kmem-ops-board"
MANIFEST = "radar_manifest.json"
GIF = "radar.gif"
SLOTS = ("seed", "pending", "current", "previous")
DIGEST = re.compile(r"[0-9a-f]{64}")


def checked(record):
    if (not isinstance(record, dict) or set(record) != {"sha256", "bytes", "firstSeenUtc", "assetId"}
            or not isinstance(record["sha256"], str) or not DIGEST.fullmatch(record["sha256"])
            or type(record["assetId"]) is not int or record["assetId"] <= 0
            or type(record["bytes"]) is not int or not 1000 <= record["bytes"] <= MAX_BYTES):
        raise ValueError("invalid radar descriptor")
    stamp = record["firstSeenUtc"]
    if not isinstance(stamp, str) or not re.fullmatch(r"\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ", stamp):
        raise ValueError("invalid receipt time")
    datetime.strptime(stamp, "%Y-%m-%dT%H:%M:%SZ")
    return record


def descriptors(raw):
    data = json.loads(raw)
    if (not isinstance(data, dict) or set(data) != {"schemaVersion", "current", "previous"}
            or type(data["schemaVersion"]) is not int or data["schemaVersion"] != 1):
        raise ValueError("invalid radar manifest")
    cur, prior = checked(data["current"]), data["previous"]
    if prior is None:
        return [cur]
    checked(prior)
    if (prior["firstSeenUtc"] >= cur["firstSeenUtc"] or prior["sha256"] == cur["sha256"]
            or prior["assetId"] == cur["assetId"]):
        raise ValueError("ambiguous radar ordering")
    return [cur, prior]


def safe_path(path):
    for part in (path, *path.parents):
        try:
            info = part.lstat()
        except FileNotFoundError:
            continue
        if stat.S_ISLNK(info.st_mode) or getattr(info, "st_file_attributes", 0) & 0x400:
            raise ValueError("reparse point")


def read(path, limit):
    safe_path(path)
    if not path.is_file() or path.stat().st_size > limit:
        raise ValueError("invalid local path")
    with path.open("rb") as stream:
        data = stream.read(limit + 1)
    if len(data) > limit:
        raise ValueError("oversize local file")
    return data


def atomic(path, data, guard=lambda: True, stamp=None, create_only=False):
    safe_path(path)
    fd, temporary = tempfile.mkstemp(prefix=".kmem-radar-", suffix=".tmp", dir=path.parent)
    try:
        with os.fdopen(fd, "wb") as stream:
            stream.write(data)
        if stamp is not None:
            os.utime(temporary, (stamp, stamp))
        if not guard():
            raise ValueError("concurrent change")
        if not create_only:
            os.replace(temporary, path)
        elif os.name == "nt":
            os.rename(temporary, path)  # Windows refuses to replace an existing name.
        else:
            os.link(temporary, path)
    finally:
        Path(temporary).unlink(missing_ok=True)


def matches(record, data):
    return len(data) == record["bytes"] and hashlib.sha256(data).hexdigest() == record["sha256"]


def cache_entry(cache, slot):
    if slot not in SLOTS:
        raise ValueError("unknown slot")
    try:
        header, body = read(cache / slot, MAX_BYTES + 512).split(b"\n", 1)
        record = checked(json.loads(header))
        if matches(record, body):
            return record, body
    except (ValueError, OSError, TypeError):
        pass
    return None, None


def store(cache, slot, record, data):
    if slot not in SLOTS or not matches(checked(record), data):
        raise ValueError("unverified radar")
    validate_radar_gif(data)
    safe_path(cache)
    cache.mkdir(parents=True, exist_ok=True)
    atomic(cache / slot, json.dumps(record, sort_keys=True).encode() + b"\n" + data)


def local_cache(root, runtime):
    cache = runtime.parent / "radar-delivery-v1"
    safe_path(root)
    safe_path(cache)
    if cache.resolve().is_relative_to(root.resolve()):
        raise ValueError("cache inside checkout")
    return cache


def git(root, *args):
    # All lookups are local. Never lazy-fetch a missing object or prompt.
    allowed = {"SYSTEMROOT", "WINDIR", "PATH", "TEMP", "TMP", "PROGRAMFILES"}
    env = {k: v for k, v in os.environ.items() if k.upper() in allowed}
    env.update(GIT_ALLOW_PROTOCOL="file", GIT_NO_LAZY_FETCH="1", GIT_TERMINAL_PROMPT="0",
               GIT_CONFIG_NOSYSTEM="1", GIT_CONFIG_GLOBAL=os.devnull)
    return subprocess.run(["git", "--no-optional-locks", "--no-replace-objects", *args],
                          cwd=root, env=env, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
                          stdin=subprocess.DEVNULL, check=True, timeout=0.75,
                          creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0)).stdout


def blob_id(data):
    return b"100644 blob " + hashlib.sha1(b"blob %d\0" % len(data) + data).hexdigest().encode()


def checkout(root, raw, expected=None):
    safe_path(root / ".git")
    refs = git(root, "rev-parse", "HEAD", "origin/main").decode().splitlines()
    if (len(refs) != 2 or refs[0] != refs[1] or not re.fullmatch("[0-9a-f]{40}", refs[0])
            or expected is not None and refs[0] != expected):
        raise ValueError("checkout changed")
    listing = git(root, "ls-tree", refs[0], "--", MANIFEST, GIF).splitlines()
    entries = {line.split(b"\t")[1]: line.split(b"\t")[0] for line in listing}
    if entries.get(MANIFEST.encode()) != blob_id(raw.replace(b"\r\n", b"\n")):
        raise ValueError("manifest changed")
    return refs[0], entries.get(GIF.encode())


def tracked_seed(root, cache, record, tracked):
    data = read(root / GIF, MAX_BYTES)
    if not matches(record, data) or tracked != blob_id(data):
        return "GIT_ONLY"
    if cache_entry(cache, "seed")[0] == record:
        return "SEEDED"
    store(cache, "seed", record, data)
    return "SEEDED"


def fill(raw, cache, deadline, *, cold=False):
    if time.monotonic() < deadline:
        try:
            from radar_fetch import hydrate
            status = hydrate(raw, cache, deadline=deadline)
            # A first-time viewer can have neither the current nor last-good
            # file. Only try an explicitly pinned predecessor on a definite
            # miss or corruption, within the same total time budget.
            if cold and status in ("MISSING", "INVALID") and deadline - time.monotonic() > 0.25:
                records = descriptors(raw)
                if len(records) == 2 and 0 <= age_seconds(records[1]) <= 900:
                    hydrate(raw, cache, deadline=deadline, previous=True)
        except Exception:
            LOG.warning("Radar retrieval unavailable; checking local fallback")


def age_seconds(record):
    stamp = datetime.strptime(record["firstSeenUtc"], "%Y-%m-%dT%H:%M:%SZ")
    return time.time() - stamp.replace(tzinfo=timezone.utc).timestamp()


def restore_tracked(root, raw, tip, tracked, record):
    """Only a server cold start can restore an absent tracked file, from Git itself."""
    if not re.fullmatch(rb"100644 blob [0-9a-f]{40}", tracked):
        return "UNPINNED"
    oid = tracked.split()[-1].decode("ascii")
    if int(git(root, "cat-file", "-s", oid)) != record["bytes"]:
        return "UNPINNED"
    body = git(root, "cat-file", "blob", oid)
    if not matches(record, body) or blob_id(body) != tracked:
        return "UNPINNED"
    validate_radar_gif(body)
    path = root / GIF

    def unchanged():
        return (checkout(root, raw, tip)[1] == tracked and read(root / MANIFEST, 4096) == raw
                and not path.exists() and 0 <= age_seconds(record) <= 900)

    atomic(path, body, unchanged, create_only=True)
    return "RESTORED"


def materialize(root, cache, *, expected=None, portable=False, startup=False):
    raw = read(root / MANIFEST, 4096)
    records = descriptors(raw)
    path = root / GIF
    if startup and not 0 <= age_seconds(records[0]) <= 900:
        return "STALE"
    if not portable:
        expected, tracked = checkout(root, raw, expected)
        if tracked is not None:
            if startup and not path.exists():
                return restore_tracked(root, raw, expected, tracked, records[0])
            return tracked_seed(root, cache, records[0], tracked)
    before = read(path, MAX_BYTES) if path.exists() else None
    if before is not None and (portable or startup):
        return "PRESENT"
    if before is not None and matches(records[0], before):
        return "CURRENT"
    entries = [cache_entry(cache, slot) for slot in SLOTS]
    existing = next((r for r in records if before is not None and matches(r, before)), None)
    if before is not None and existing is None:
        existing = next((r for r, body in entries if body == before), None)
        if existing is None:
            return "UNKNOWN_AGE"
    if existing and records[0]["firstSeenUtc"] <= existing["firstSeenUtc"]:
        return "RETAINED"
    if not any(entry == records[0] for entry, _ in entries):
        fill(raw, cache, time.monotonic() + (5.0 if portable or startup else 3.0),
             cold=before is None and not any(item in records for item, _ in entries))
        entries = [cache_entry(cache, slot) for slot in SLOTS]
    for record in records:
        if (startup or (before is None and not portable)) and not 0 <= age_seconds(record) <= 900:
            return "STALE"
        if existing and record["firstSeenUtc"] <= existing["firstSeenUtc"]:
            return "RETAINED"
        body = next((data for entry, data in entries if entry == record), None)
        if body is None:
            continue
        try:
            validate_radar_gif(body)
        except ValueError:
            continue
        # Preserve prior receipt and incoming receipt independently if a swap fails.
        if not portable:
            if existing and cache_entry(cache, "seed")[0] != existing:
                store(cache, "seed", existing, before)
            if cache_entry(cache, "pending")[0] != record:
                store(cache, "pending", record, body)

        def unchanged():
            if startup and not 0 <= age_seconds(record) <= 900:
                return False
            if not portable and checkout(root, raw, expected)[1] is not None:
                return False
            return (read(root / MANIFEST, 4096) == raw
                    and (read(path, MAX_BYTES) if path.exists() else None) == before)

        # Last-Modified orders local deliveries. Source age stays in firstSeenUtc.
        stamp = int(time.time())
        if before is not None:
            prior = int(path.stat().st_mtime)
            if prior > stamp:
                return "CLOCK"
            stamp = max(stamp, prior + 1)
        atomic(path, body, unchanged, stamp, create_only=before is None)
        return "INSTALLED" if record == records[0] else "FALLBACK"
    return "MISSING"


def after_sync(repo, runtime, outcome):
    """Only the already synchronized maintained checkout, never a scratch clone."""
    if repo.expected_remote != REMOTE:
        return "SKIPPED"
    started = time.monotonic()
    root = repo.repo_dir
    result = materialize(root, local_cache(root, runtime), expected=outcome.origin_sha)
    LOG.info("Radar local sync=%s commit=%.12s durationMs=%d",
             result, outcome.origin_sha, (time.monotonic() - started) * 1000)
    return result


def verify_standby(repo, runtime, *, deadline=None):
    """One expiring read-only check called by the healthy, locked standby only."""
    started = time.monotonic()
    result = "SKIPPED"
    asset = 0
    try:
        if repo.expected_remote != REMOTE or not (repo.repo_dir / MANIFEST).is_file():
            return result
        from radar_fetch import EXPIRE, hydrate
        until = min(started + 6, started + EXPIRE - time.time(),
                    deadline if deadline is not None else started + 6)
        if time.monotonic() >= until:
            return result
        root = repo.repo_dir
        cache = local_cache(root, runtime)
        marker = cache / "standby-v1.attempted"
        safe_path(marker)
        if marker.exists():
            result = "ALREADY_ATTEMPTED"
            return result
        raw = read(root / MANIFEST, 4096)
        record = descriptors(raw)[0]
        tip, tracked = checkout(root, raw)
        if tracked is None:
            return result
        data = read(root / GIF, MAX_BYTES)
        if not matches(record, data) or tracked != blob_id(data):
            return result
        validate_radar_gif(data)
        asset = record["assetId"]
        cache.mkdir(parents=True, exist_ok=True)
        with tempfile.TemporaryDirectory(prefix="standby-", dir=cache) as folder:
            private = Path(folder)
            safe_path(private)
            if (until - time.monotonic() < 0.25 or time.time() >= EXPIRE
                    or read(root / MANIFEST, 4096) != raw):
                return result
            # Persist before network access. Never retry after an ambiguous result.
            with marker.open("xb") as stream:
                stream.write((tip + "\n").encode("ascii"))
                stream.flush()
                os.fsync(stream.fileno())
            result = "UNCONFIRMED"
            if time.monotonic() >= until or time.time() >= EXPIRE:
                return result
            hydrate(raw, private, deadline=until)
            if time.monotonic() >= until:
                return result
            if (cache_entry(private, "current") == (record, data)
                    and checkout(root, raw, tip)[1] == tracked and read(root / MANIFEST, 4096) == raw
                    and read(root / GIF, MAX_BYTES) == data and time.monotonic() < until):
                result = "VERIFIED"
        return result
    except Exception:
        result = "UNAVAILABLE"
        return result
    finally:
        LOG.info("Radar standby cold=%s asset=%d durationMs=%d",
                 result, asset, (time.monotonic() - started) * 1000)


def prepare(root, runtime, *, startup=False):
    archive = not (root / ".git").exists()
    if not startup and not archive:
        raise ValueError("not an archive")
    if (root / GIF).exists():
        return "PRESENT"
    if not (root / MANIFEST).is_file():
        return "NO_MANIFEST"
    return materialize(root, local_cache(root, runtime), portable=archive, startup=startup)


if __name__ == "__main__":
    import sys
    from updater_git import default_runtime_root

    args = sys.argv[1:]
    serving = args == ["--serve"]
    if not serving and (len(args) != 2 or args[0] != "--portable"):
        raise SystemExit(2)
    folder = Path(__file__).resolve().parent if serving else Path(args[1]).absolute()
    try:
        status = prepare(folder, default_runtime_root(), startup=serving)
    except Exception:
        status = "UNAVAILABLE"
    print("Radar local " + status)
    if not serving and status not in ("INSTALLED", "FALLBACK", "PRESENT"):
        raise SystemExit(1)
