"""One publication-bound, read-only review. No input paths, task, or apply mode."""
import ctypes
import os
from pathlib import Path
import re
import stat
import time

from radar_local import REMOTE

# Pin the prior scheduled publication and two local *push confirmations*.
# A clone, synced standby, role argument or hostname alone is insufficient.
BASE = "4ac9f9b3a2c8d08b96d1ff8ebb9b6f3844c5a1f7"
CONFIRMED = ("ed461fb685be", "2fa3af4fe1c8")
MAX_FILES = 32
MAX_BYTES = 16 * 1024 * 1024
DAY = 86400
MARK = "KMEM-CACHE-v1"
TEMP = r"[a-z0-9_]{8}"


def require(condition):
    if not condition:
        raise ValueError("review held")


def safe(path, directory=False):
    # Check from the drive down, without following a junction to inspect it.
    require(path.is_absolute() and path.drive.upper() == "C:" and ".." not in path.parts)
    for p in (*reversed(path.parents), path):
        s = p.lstat()
        require(not s.st_file_attributes & (0x400 | 0x1000 | 0x40000 | 0x400000))
        if p != path or directory:
            require(stat.S_ISDIR(s.st_mode))
        else:
            require(stat.S_ISREG(s.st_mode) and s.st_nlink == 1)
    return s


def local_root(co):
    # Use the user's fixed local Windows application-data folder only.
    buf = ctypes.create_unicode_buffer(260)
    require(ctypes.windll.shell32.SHGetFolderPathW(None, 0x801c, None, 0, buf) == 0)
    base = Path(buf.value)
    require(base.drive.upper() == "C:" and ctypes.windll.kernel32.GetDriveTypeW("C:\\") == 3)
    require(base == Path(os.environ["LOCALAPPDATA"]))
    root = base / "KMEMOpsBoard"
    require(co.runtime_root == root / "updater-runtime")
    safe(root, True)
    return root


def history(root):
    # Only recognize our own fixed successful-push lines in a bounded log tail.
    log = root / "logs" / "updater.log"
    info = safe(log)
    with log.open("rb") as stream:
        stream.seek(max(0, info.st_size - 131072))
        lines = stream.read(131072).splitlines()
    for sha in CONFIRMED:
        pattern = (rb"2026-12-31T[0-9:]{8}Z INFO Generated update pushed sha=" + sha.encode()
                   + rb" role=PRIMARY pushConfirmedUtc=2026-12-31T[0-9:]{8}Z weatherUpdated=True")
        require(any(re.fullmatch(pattern, line) for line in lines))
    return lines


def entries(folder, deadline, cap=128):
    safe(folder, True)
    with os.scandir(folder) as scan:
        for n, entry in enumerate(scan, 1):
            require(n <= cap and time.monotonic() < deadline)
            yield folder / entry.name


def leaves(root, deadline):
    # Exact producer names only. Never walk a scratch checkout, cache slot,
    # log directory, backup, or any tree below an unrecognized name.
    cache = root / "radar-delivery-v1"
    try:
        safe(cache, True)
    except FileNotFoundError:
        pass
    else:
        for item in entries(cache, deadline):
            if re.fullmatch(r"\.kmem-radar-" + TEMP + r"\.tmp", item.name):
                yield item
    for folder in entries(root / "updater-runtime", deadline):
        if re.fullmatch("radar-readback-" + TEMP, folder.name):
            pattern = "current"
        elif re.fullmatch("radar-temp-v1-" + TEMP, folder.name):
            pattern = r"radar-[0-9a-f]{64}\.gif"
        else:
            continue
        group = list(entries(folder, deadline, 2))
        if len(group) == 1 and re.fullmatch(pattern, group[0].name):
            yield group[0]


def inventory(root, now):
    # Metadata only. Even a matching old file is not authorized for disposal.
    deadline = time.monotonic() + 0.5
    def snapshot():
        rows = {}
        for path in leaves(root, deadline):
            s = safe(path)
            require(len(rows) < MAX_FILES and 0 <= s.st_size <= 4194816)
            birth = s.st_birthtime_ns if hasattr(s, "st_birthtime_ns") else s.st_ctime_ns
            require(0 < s.st_mtime <= now and 0 < birth <= now * 1000000000)
            rows[path] = (s.st_dev, s.st_ino, s.st_size, s.st_mtime_ns, birth)
        require(time.monotonic() < deadline)
        return rows
    rows = snapshot()
    require(snapshot() == rows)
    cutoff = int(now - 14 * DAY) * 1000000000
    old = [size for _, _, size, modified, created in rows.values()
           if max(modified, created) <= cutoff]
    require(sum(old) <= MAX_BYTES)
    return f"N={len(old)} B={sum(old)}"


def eligible(co, owner, status):
    return (os.name == "nt" and co.role == "PRIMARY" and not co.require_owned_cycle
            and not co.force_failover and co.publish_reason == "SCHEDULED"
            and co.repo.expected_remote == REMOTE and not co.feed_takeover_active
            and co.last_generated_notam_status in ("OK", "", None)
            and owner.lease["owner"] == "PRIMARY" and owner.lease["state"] == "ACTIVE"
            and owner.lease["baseSha"] == owner.code_sha
            and status.get("activeRole") == "PRIMARY" and status.get("updateStatus") == "OK"
            and status.get("publishReason") == "SCHEDULED" and not status.get("notamHandoff"))


def observe(co, owner, previous, outcome, sha, logger):
    if previous.get("publishBaseSha") != BASE or not eligible(co, owner, previous):
        return
    require(outcome.origin_sha == sha and re.fullmatch("[a-f0-9]{40}", sha))
    require(time.monotonic() - co.cycle_started_monotonic < 480)
    root = local_root(co)
    history(root)
    result = inventory(root, co.now_fn().timestamp())
    logger.info("%s %s %s", MARK, sha, result)


def receipt(co, owner, previous):
    if (previous.get("publishBaseSha") == BASE or not eligible(co, owner, previous)
            or not "2026-12-31T01:10:00Z" <= previous["heartbeatUtc"] < "2026-12-31T01:25:00Z"):
        return ""
    # A receipt belongs to exactly the immediately preceding commit. Never
    # relay a raw line, a pathname, a volume measurement, or diagnostic text.
    require(re.fullmatch("[a-f0-9]{40}", owner.code_sha))
    pattern = (rb"2026-12-31T[0-9:]{8}Z INFO KMEM-CACHE-v1 " + owner.code_sha.encode()
               + rb" N=([0-9]{1,2}) B=([0-9]{1,8})")
    hits = [m for line in history(local_root(co)) if (m := re.fullmatch(pattern, line))]
    if len(hits) != 1:
        return ""
    count, size = map(int, hits[0].groups())
    require(count <= MAX_FILES and size <= min(MAX_BYTES, count * 4194816))
    return f"{MARK}: N={count} B={size}"
