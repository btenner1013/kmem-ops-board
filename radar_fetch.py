"""Digest-bound release reader. No weather requests, credentials or writes to Git."""
from __future__ import annotations

import json
import os
from pathlib import Path
import re
import subprocess
import sys
import time
import urllib.error
import urllib.request
from datetime import datetime, timezone
from email.utils import parsedate_to_datetime

from radar_gif import MAX_BYTES, validate_radar_gif

# Bound the dual qualification only. This cutoff never stops the tracked GIF.
EXPIRE = datetime(2026, 12, 30, 20, 0, tzinfo=timezone.utc).timestamp()
PUBLIC = "https://github.com/btenner1013/kmem-ops-board/releases/download/kmem-radar-pilot-v1/radar-"
CDN = "https://release-assets.githubusercontent.com/"
FRESH_SECONDS = 15 * 60


class ReleaseRedirect(urllib.request.HTTPRedirectHandler):
    max_redirections = 1

    def redirect_request(self, req, fp, code, msg, headers, newurl):
        if not req.full_url.startswith(PUBLIC) or not newurl.startswith(CDN):
            raise ValueError("unexpected release redirect")
        return super().redirect_request(req, fp, code, msg, headers, newurl)


def cooldown(value, now):
    try:
        value = (value or "").strip()
        end = now + int(value) if value.isdigit() else parsedate_to_datetime(value).timestamp()
        return int(max(now + 60, end)) + 1
    except (ValueError, TypeError, OverflowError, AttributeError):
        return int(now) + 3601


def public_bytes(digest, size):
    if not re.fullmatch("[a-f0-9]{64}", digest) or not 1000 <= size <= MAX_BYTES:
        raise ValueError("invalid asset")
    url = PUBLIC + digest + ".gif"
    req = urllib.request.Request(url, headers={"User-Agent": "KMEM-radar/1", "Accept": "application/octet-stream"})
    try:
        with urllib.request.build_opener(ReleaseRedirect()).open(req, timeout=3.0) as reply:
            if reply.status != 200 or reply.headers.get("Content-Encoding", "identity") != "identity":
                raise ValueError("invalid response")
            return reply.read(size + 1)
    except urllib.error.HTTPError as exc:
        with exc:
            if exc.code in (403, 429, 503) or exc.headers.get("Retry-After"):
                return b"HOLD " + str(cooldown(exc.headers.get("Retry-After"), time.time())).encode()
            if exc.code in (404, 410):
                return b"MISSING"
            raise


def read_asset(rec, deadline):
    # Bound DNS, redirects and the entire body, including a trickling connection.
    safe = {"SYSTEMROOT", "WINDIR", "LOCALAPPDATA", "PATH", "TEMP", "TMP", "USERPROFILE"}
    left = deadline - time.monotonic()
    if left < 0.25:
        raise TimeoutError()
    return subprocess.run(
        [sys.executable, "-E", "-s", "-B", str(Path(__file__).resolve()), "--read",
         rec["sha256"], str(rec["bytes"])],
        env={k: v for k, v in os.environ.items() if k.upper() in safe},
        stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
        check=True, timeout=left, creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
    ).stdout


def validate_records(raw):
    import radar_local as local

    def unique(pairs):
        if len(dict(pairs)) != len(pairs):
            raise ValueError("ambiguous metadata")
        return dict(pairs)

    if not isinstance(raw, bytes) or len(raw) > 4096:
        raise ValueError("bad metadata")
    json.loads(raw, object_pairs_hook=unique)
    return local.descriptors(raw)


def hydrate(raw, cache, *, deadline, previous=False):
    """Read one verified record without changing its original age or slot."""
    import radar_local as local
    try:
        records = validate_records(raw)
        if previous and len(records) != 2:
            return "MISSING"
        rec = records[1 if previous else 0]
        now = time.time()
        age = now - datetime.strptime(rec["firstSeenUtc"], "%Y-%m-%dT%H:%M:%SZ").replace(tzinfo=timezone.utc).timestamp()
        if not 0 <= age <= FRESH_SECONDS:
            return "STALE"
        cache = Path(cache)
        if cache.is_symlink() or getattr(cache, "is_junction", lambda: False)():
            return "INVALID"
        for slot in local.SLOTS:
            old, body = local.cache_entry(cache, slot)
            if old == rec:
                validate_radar_gif(body)
                return "CACHED"
            if old and (old["firstSeenUtc"] >= rec["firstSeenUtc"] or old["assetId"] == rec["assetId"]
                        or old["sha256"] == rec["sha256"]):
                return "REGRESSION"
        hold = cache / "retry-after"
        if hold.exists() and int(local.read(hold, 32)) > now:
            return "COOLDOWN"
        data = read_asset(rec, deadline)
        if re.fullmatch(rb"HOLD [0-9]{1,20}", data):
            cache.mkdir(exist_ok=True, parents=True)
            local.atomic(hold, data[5:])
            return "COOLDOWN"
        if time.monotonic() >= deadline:
            return "UNAVAILABLE"
        if data == b"MISSING":
            return "MISSING"
        if not local.matches(rec, data):
            return "INVALID"
        validate_radar_gif(data)
        if not 0 <= time.time() - (now - age) <= FRESH_SECONDS:
            return "STALE"
        # The caller owns the local lock or a private empty cache, and rechecks
        # the pinned publication before replacing any visible file.
        local.store(cache, "previous" if previous else "current", rec, data)
        return "FALLBACK" if previous else "READY"
    except (OSError, TimeoutError, subprocess.SubprocessError):
        return "UNAVAILABLE"
    except Exception:
        return "INVALID"


if __name__ == "__main__":
    if len(sys.argv) != 4 or sys.argv[1] != "--read":
        raise SystemExit(2)
    try:
        sys.stdout.buffer.write(public_bytes(sys.argv[2], int(sys.argv[3])))
    except Exception:
        raise SystemExit(1)
