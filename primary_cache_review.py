"""One publication-bound, read-only review. No input paths, task, or apply mode."""
import ctypes
import os
from pathlib import Path
import re
import shutil
import stat
import subprocess
import sys
import time

from radar_local import REMOTE

# Pin the prior scheduled publication and two local *push confirmations*.
# A clone, synced standby, role argument or hostname alone is insufficient.
BASE = "0ed10de18f7ea58511c445bd8f0bcf6b3258e991"
CONFIRMED = ("e5c0b962ea51", "1d5a759938cc")
MAX_FILES = 32
MAX_BYTES = 16 * 1024 * 1024
DAY = 86400
MARK = "KMEM-CACHE-v2"
TEMP = r"[a-z0-9_]{8}"
MODULES = frozenset(("atis_history", "bwc_history", "host_health_history", "kmem_updater",
                     "pages_recovery", "primary_cache_review", "radar_delivery", "radar_fetch",
                     "radar_gif", "radar_lifecycle", "radar_local", "radar_loopback",
                     "radar_retirement", "radar_shadow", "taf_current", "update_weather_local",
                     "updater_git"))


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


def bytecode(repo, tracked, deadline):
    folder = repo / "__pycache__"
    try:
        safe(folder, True)
    except FileNotFoundError:
        return
    for path in entries(folder, deadline):
        match = re.fullmatch(r"([a-z_]+)\.(cpython-3(?:9|1[0-4]))\.pyc", path.name)
        if not match:
            continue
        module, tag = match.groups()
        if (module in MODULES and tag != sys.implementation.cache_tag
                and module + ".py" in tracked and "__pycache__/" + path.name not in tracked):
            safe(repo / (module + ".py"))
            yield path


def inventory(root, now, repo=None, tracked=()):
    # Metadata only. Even a matching old file is not authorized for disposal.
    deadline = time.monotonic() + 0.5
    def snapshot():
        rows = {}
        files = list(leaves(root, deadline))
        if repo is not None:
            files.extend(bytecode(repo, tracked, deadline))
        for path in files:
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


def footprint(repo, sha):
    """Private local log only. Logical sizes, excluding untracked and personal files."""
    safe(repo, True)
    objects = repo / ".git" / "objects"
    safe(objects, True)
    require(re.fullmatch("[a-f0-9]{40}", sha))
    require(not any(os.path.lexists(repo / ".git" / k) for k in
                    ("commondir", "objects/info/alternates", "objects/info/http-alternates")))
    deadline = time.monotonic() + 4
    # No transport, hooks, maintenance, checkout, credentials or environment overrides.
    env = {k:v for k,v in os.environ.items() if k.upper() in ("WINDIR","PATH","SYSTEMROOT","PROGRAMFILES")}
    env.update(GIT_ALLOW_PROTOCOL="", GIT_OPTIONAL_LOCKS="0", GIT_NO_LAZY_FETCH="1",
               GIT_CONFIG_GLOBAL=os.devnull, GIT_CONFIG_NOSYSTEM="1", GIT_TERMINAL_PROMPT="0")
    tree = subprocess.run(["git","--no-optional-locks","--no-lazy-fetch","--no-replace-objects",
                           "-c","core.fsmonitor=false","-c","core.hooksPath=NUL",
                           "ls-tree","-rlz",sha], cwd=repo, env=env, check=True, timeout=3,
                          stdin=subprocess.DEVNULL, stdout=subprocess.PIPE,
                          stderr=subprocess.DEVNULL, creationflags=subprocess.CREATE_NO_WINDOW).stdout
    require(0 < len(tree) <= 1048576 and tree.endswith(b"\0"))
    tracked = set()
    total = 0
    for line in tree[:-1].split(b"\0"):
        fields, path = line.split(b"\t",1)
        mode, kind, oid, size = fields.split()
        require(kind == b"blob" and mode in (b"100644",b"100755") and size.isdigit())
        tracked.add(path.decode("utf-8"))
        total += int(size)
    require("kmem_updater.py" in tracked and "index.html" in tracked)
    loose = packed = indexes = count = 0
    for folder in entries(objects, deadline, 260):
        pack = folder.name == "pack"
        if not pack and not re.fullmatch("[0-9a-f]{2}",folder.name):
            continue
        for item in entries(folder, deadline, 4096):
            count += 1
            require(count <= 20000)
            pattern = r"pack-[0-9a-f]{40}\.(pack|idx|rev|bitmap)" if pack else "[0-9a-f]{38}"
            if not re.fullmatch(pattern,item.name):
                continue
            s = item.lstat()
            require(stat.S_ISREG(s.st_mode) and not s.st_file_attributes & (0x400|0x1000|0x40000|0x400000))
            if not pack:
                loose += s.st_size
            elif item.suffix == ".pack":
                packed += s.st_size
            else:
                indexes += s.st_size
    require(time.monotonic() < deadline and packed + loose > 0)
    return tracked, (total,loose,packed,indexes,shutil.disk_usage(repo).free)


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
    tracked, sizes = footprint(co.repo.repo_dir, sha)
    result = inventory(root, co.now_fn().timestamp(), co.repo.repo_dir, tracked)
    # Never pass the private size tuple into the trailer or a tracked file.
    logger.info("KMEM-LOCAL-SIZE tracked=%d loose=%d packed=%d indexes=%d free=%d", *sizes)
    logger.info("%s %s %s", MARK, sha, result)


def receipt(co, owner, previous):
    if (previous.get("publishBaseSha") == BASE or not eligible(co, owner, previous)
            or not "2026-12-31T02:30:00Z" <= previous["heartbeatUtc"] < "2026-12-31T02:45:00Z"):
        return ""
    # A receipt belongs to exactly the immediately preceding commit. Never
    # relay a raw line, a pathname, a volume measurement, or diagnostic text.
    require(re.fullmatch("[a-f0-9]{40}", owner.code_sha))
    pattern = (rb"2026-12-31T[0-9:]{8}Z INFO KMEM-CACHE-v2 " + owner.code_sha.encode()
               + rb" N=([0-9]{1,2}) B=([0-9]{1,8})")
    hits = [m for line in history(local_root(co)) if (m := re.fullmatch(pattern, line))]
    if len(hits) != 1:
        return ""
    count, size = map(int, hits[0].groups())
    require(count <= MAX_FILES and size <= min(MAX_BYTES, count * 4194816))
    return f"{MARK}: N={count} B={size}"
