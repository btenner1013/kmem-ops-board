"""Time-limited post-confirmation KNQA transport proof. Never promotes an asset."""
from __future__ import annotations

import hashlib
import json
import os
from pathlib import Path
import re
import subprocess
import tempfile
import time

from radar_gif import MAX_BYTES, validate_radar_gif


REPOSITORY = "btenner1013/kmem-ops-board"
TAG = "kmem-radar-pilot-v1"
RELEASE_ID = 504325424
TARGET = "9c9da929be3fb38d8d58281ae22c84854b3917dc"
START = 1798653600  # 2026-12-30 18:00:00Z
EXPIRE = START + 70 * 60  # Final scheduled qualification at 19:05, stop at 19:10Z.
# Retain two manual preflight receipts and six scheduled ones without deleting
# any assets. Keep the original four maximum-size loops' aggregate byte limit.
SLOTS = 2 + 6
MAX_TOTAL = 16 * 1024 * 1024
BUDGET = 6.0
GH = Path(r"C:\Program Files\GitHub CLI\gh.exe")
PREFIX = f"repos/{REPOSITORY}/releases"
NAME = re.compile(r"radar-([0-9a-f]{64})\.gif")


def asset_name(data):
    validate_radar_gif(data)
    return "radar-" + hashlib.sha256(data).hexdigest() + ".gif"


def verified_asset(entry):
    name = NAME.fullmatch(entry.get("name", ""))
    return bool(name and entry.get("state") == "uploaded"
                and type(entry.get("id")) is int and entry["id"] > 0
                and entry.get("digest") == "sha256:" + name[1]
                and type(entry.get("size")) is int and 1000 <= entry["size"] <= MAX_BYTES)


def _run(args, cwd, deadline):
    left = deadline - time.monotonic()
    if left < 0.25:
        raise TimeoutError()
    # Use an existing noninteractive CLI login only. Never export tokens, invoke
    # a shell, log response text or let user prompts/CLI updates stall the host.
    allow = {"APPDATA", "LOCALAPPDATA", "USERPROFILE", "SYSTEMROOT", "WINDIR",
             "PROGRAMFILES", "HOMEDRIVE", "HOMEPATH", "TEMP", "TMP", "PATH"}
    env = {k: v for k, v in os.environ.items() if k.upper() in allow}
    env.update(GH_HOST="github.com", GH_PROMPT_DISABLED="1", GH_NO_UPDATE_NOTIFIER="1",
               GH_NO_EXTENSION_UPDATE_NOTIFIER="1", GIT_TERMINAL_PROMPT="0",
               GIT_ALLOW_PROTOCOL="file", GIT_NO_LAZY_FETCH="1", GIT_OPTIONAL_LOCKS="0")
    return subprocess.run(args, input=b"", cwd=cwd, env=env,
                          stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, check=True,
                          timeout=left, creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0)).stdout


def _api(endpoint, directory, deadline):
    return json.loads(_run([str(GH), "api", "--method", "GET", endpoint], directory, deadline))


def _upload(data, name, directory, deadline):
    # The CLI never replaces an existing asset without --clobber.
    with tempfile.TemporaryDirectory(dir=directory, prefix="radar-pilot-") as tmp:
        path = Path(tmp).resolve() / name
        with path.open("xb") as stream:
            stream.write(data)
        _run([str(GH), "release", "upload", TAG, str(path), "--repo", REPOSITORY],
             directory, deadline)


def _assets(directory, deadline):
    release = _api(f"{PREFIX}/tags/{TAG}", directory, deadline)
    upload = f"https://uploads.github.com/{PREFIX}/{RELEASE_ID}/assets"
    if (not RELEASE_ID or release.get("id") != RELEASE_ID or release.get("tag_name") != TAG
            or release.get("target_commitish") != TARGET
            or release.get("draft") is not False or release.get("prerelease") is not True
            or release.get("immutable", False) is not False
            or release.get("upload_url") != upload + "{?name,label}"):
        return "WRONG_RELEASE"
    assets = release.get("assets")
    if not isinstance(assets, list) or not all(verified_asset(a) for a in assets):
        return "UNEXPECTED_ASSETS"
    return assets


def _stage(data, directory, deadline):
    name = asset_name(data)
    assets = _assets(directory, deadline)
    if not isinstance(assets, list):
        return assets
    if len(assets) >= SLOTS or sum(a["size"] for a in assets) + len(data) > MAX_TOTAL:
        return "CAPACITY"
    for a in assets:
        if a["name"] == name:
            return "UNCHANGED" if a["size"] == len(data) else "DIGEST_MISMATCH"
    # One create-only upload. Read back the release and require GitHub's own
    # digest and size. No retry on an ambiguous write or delayed readback.
    _upload(data, name, directory, deadline)
    try:
        fresh = _assets(directory, deadline)
        if (isinstance(fresh, list) and len(fresh) <= SLOTS
                and sum(a["size"] for a in fresh) <= MAX_TOTAL):
            if any(a["name"] == name and a["size"] == len(data) for a in fresh):
                return "STAGED"
    except Exception:
        pass
    return "UNCONFIRMED"


def stage_confirmed(coordinator, outcome, final_sha):
    """Call only after the owning run's weather push, release and regular sync."""
    started = time.monotonic()
    now = time.time()
    if not RELEASE_ID or not START <= now < EXPIRE:
        return "INACTIVE"
    began = coordinator.cycle_started_monotonic
    if began is None or started - began > 540:
        return "NO_BUDGET"
    repo = coordinator.repo
    if (repo.expected_remote != "github.com/" + REPOSITORY
            or not re.fullmatch("[0-9a-f]{40}", final_sha) or outcome.origin_sha != final_sha):
        return "SUPERSEDED"
    stop = coordinator.runtime_root / (TAG + ".stopped")
    if stop.exists():
        return "STOPPED"
    if not GH.is_file():
        return "NO_CLI"
    try:
        deadline = started + min(BUDGET, EXPIRE - time.time())
        # Pin the already-public commit's blob, never a worktree file.
        git = ["git", "--no-optional-locks", "--no-replace-objects"]
        tip = _run(git + ["rev-parse", "HEAD", "origin/main"], repo.repo_dir, deadline)
        if tip.decode().splitlines() != [final_sha, final_sha]:
            return "SUPERSEDED"
        obj = final_sha + ":radar.gif"
        size = int(_run(git + ["cat-file", "-s", obj], repo.repo_dir, deadline))
        if not 1000 <= size <= MAX_BYTES:
            return "INVALID_SIZE"
        data = _run(git + ["cat-file", "blob", obj], repo.repo_dir, deadline)
        if len(data) != size:
            return "INVALID_SIZE"
        if time.time() >= EXPIRE or time.monotonic() >= deadline:
            return "NO_BUDGET"
        # Persist the stop before any network request. A crash, 429, missing
        # auth, timeout or response ambiguity disables this host for the rest
        # of the pilot, irrespective of transport Retry-After length.
        stop.touch(exist_ok=False)
        result = _stage(data, coordinator.runtime_root, deadline)
        if result in ("STAGED", "UNCHANGED"):
            stop.unlink()
        return result
    except Exception:
        return "UNAVAILABLE"
