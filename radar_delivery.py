"""Bounded dual delivery. Expiry and any retirement are independently gated."""
from __future__ import annotations

from datetime import datetime, timezone
import hashlib
import json
import logging
import re
import tempfile
import time

import radar_fetch as fetch
import radar_local as local
import radar_shadow as transport
import radar_lifecycle as lifecycle

LOG = logging.getLogger("kmem-updater.radar")
NAME = "radar_manifest.json"
OPENING = 12
OPENING_BYTES = 1299853
LIMIT = OPENING + 12
SECONDS = 7.0
MAX_EXPIRY_SECONDS = 5.0
START = datetime(2026, 12, 30, 20, 25, tzinfo=timezone.utc).timestamp()
END = datetime(2026, 12, 30, 23, 40, tzinfo=timezone.utc).timestamp()
SWITCH = "radar_qualification.json"
PERMIT = b'{"enabled":true,"window":"20261230T2340Z"}'
HOLD = "radar-qualification-20261230T2340Z.hold"


def permitted(scratch):
    # A separate immutable lease checkout carries the normal synchronized switch.
    # Missing, damaged, disabled or superseded settings default to legacy-only.
    return (START <= time.time() < END
            and local.read(scratch.path / SWITCH, 128).strip() == PERMIT)


def inventory(assets):
    if (not isinstance(assets, list) or not OPENING <= len(assets) <= LIMIT
            or not all(transport.verified_asset(a) for a in assets)
            or len({a["name"] for a in assets}) != len(assets)
            or len({a["id"] for a in assets}) != len(assets)):
        return None
    total = sum(a["size"] for a in assets)
    if (not OPENING_BYTES <= total <= transport.MAX_TOTAL
            or len(assets) == OPENING and total != OPENING_BYTES):
        return None
    return {(a["id"], a["name"], a["size"]) for a in assets}


def receipt(output):
    if not isinstance(output, str) or len(output) > 131072:
        return None
    lines = [line for line in output.splitlines() if line.startswith("KMEM-RADAR-v1 ")]
    if len(lines) != 1:
        return None
    m = re.fullmatch(r"KMEM-RADAR-v1 (\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ) ([1-9][0-9]{3,6}) ([a-f0-9]{64})", lines[0])
    if not m:
        return None
    return {"firstSeenUtc": m[1], "bytes": int(m[2]), "sha256": m[3]}


def candidate(co, owner, started, parsed, deadline, persistent=False):
    scratch = owner.scratch
    enabled = lifecycle.switched if persistent else permitted
    now = co.now_fn()
    if (not parsed or co.repo.expected_remote != "github.com/" + transport.REPOSITORY
            or co.role not in ("PRIMARY", "BACKUP") or not enabled(scratch)
            or co.publish_reason not in ("SCHEDULED", "HEARTBEAT_FAILOVER")
            or co.last_generated_notam_status not in ("OK", "", None)
            or owner.lease.get("owner") != co.role or owner.lease.get("state") != "ACTIVE"
            or co.cycle_started_monotonic is None
            or time.monotonic() - co.cycle_started_monotonic > 510
            or co.repo.sha("origin/main") != owner.lease_sha
            or scratch.sha("HEAD") != owner.lease_sha
            or scratch.read_json("HEAD", "updater_lease.json") != owner.lease):
        return None
    seen = datetime.strptime(parsed["firstSeenUtc"], "%Y-%m-%dT%H:%M:%SZ").replace(tzinfo=timezone.utc)
    expires = datetime.fromisoformat(owner.lease["expiresUtc"].replace("Z", "+00:00"))
    if (not started.replace(microsecond=0) <= seen <= now or (now - seen).total_seconds() > 90
            or (expires - now).total_seconds() <= 120):
        return None
    body = local.read(scratch.path / "radar.gif", transport.MAX_BYTES)
    if parsed["bytes"] != len(body) or parsed["sha256"] != hashlib.sha256(body).hexdigest():
        return None
    name = transport.asset_name(body)
    descriptor = scratch.path / NAME
    prior = fetch.validate_records(local.read(descriptor, 4096)) if descriptor.exists() else []
    if any(r["sha256"] == parsed["sha256"] or r["firstSeenUtc"] >= parsed["firstSeenUtc"] for r in prior):
        return None
    directory = co.runtime_root
    hold = directory / ("kmem-temp-v1.hold" if persistent else HOLD)
    local.safe_path(hold)
    if persistent:
        window_hold = directory / HOLD
        local.safe_path(window_hold)
        if window_hold.exists() and int(local.read(window_hold, 24)) > time.time():
            return None
    if (not transport.GH.is_file() or (directory / (transport.TAG + ".dual-stopped")).exists()
            or (directory / (transport.TAG + ".stopped")).exists()
            or (hold.exists() and int(local.read(hold, 24)) > time.time())
            or deadline - time.monotonic() < 1):
        return None
    # Fail closed before network I/O. The CLI need not reveal Retry-After.
    # On ambiguous response or crash stop this qualification, or wait an
    # hour in persistent mode. Never shorten an exposed longer cooldown.
    pause = int(time.time())+3601 if persistent else int(END)
    local.atomic(hold, str(pause).encode())
    assets = transport._assets(directory, deadline)
    before = inventory(assets)
    if not before or not enabled(scratch) or deadline - time.monotonic() < 1:
        return None
    if any(a["name"] == name for a in assets):
        # Never assign a new firstSeenUtc to a previous or orphaned digest.
        local.atomic(hold, str(int(time.time()) + 61).encode())
        return None
    if persistent:
        if not prior or not any(lifecycle.anchor(a,prior[0]) for a in assets):
            return None
        expiry_start = time.monotonic()
        retired=lifecycle.expire_one(co,owner,assets,prior,deadline)
        if retired is not None:
            # Charge only confirmed expiry work separately. Its four Git
            # checks and three API operations must not consume the normal
            # transfer window. No sleeping, retry, or lease extension.
            elapsed = time.monotonic() - expiry_start
            if time.monotonic() >= deadline:
                return None
            deadline += min(elapsed, MAX_EXPIRY_SECONDS)
            LOG.info("Radar temporary transfer expired id=%d seconds=%.3f",retired,elapsed)
            assets=[a for a in assets if a["id"]!=retired]
            before=inventory(assets)
    if (not before or len(assets) >= LIMIT
            or sum(a["size"] for a in assets) + len(body) > transport.MAX_TOTAL
            or not enabled(scratch) or deadline - time.monotonic() < 1):
        return None
    if persistent:
        lifecycle.upload(body, name, owner.lease_sha, directory, deadline)
    else:
        transport._upload(body, name, directory, deadline)
    fresh = transport._assets(directory, deadline)
    after = inventory(fresh)
    if (not after or len(after) != len(before)+1 or not before < after
            or not enabled(scratch)):
        LOG.info("Radar upload inventory not confirmed")
        return None
    new, = [a for a in fresh if a["name"] == name]
    if (not transport.verified_asset(new) or new["size"] != len(body)
            or persistent and not lifecycle.uploaded(new,owner.lease_sha,parsed["firstSeenUtc"])
            or any(a["id"] == new["id"] for a in assets)):
        LOG.info("Radar upload identity not confirmed")
        return None
    if time.monotonic() >= deadline:
        LOG.info("Radar transfer deadline before readback")
        return None
    current = dict(parsed, assetId=new["id"])
    linked = {"schemaVersion": 1, "current": current, "previous": prior[0] if prior else None}
    raw = json.dumps(linked).encode()
    with tempfile.TemporaryDirectory(dir=directory, prefix="radar-readback-") as tmp:
        from pathlib import Path
        cache = Path(tmp)
        status = fetch.hydrate(raw, cache, deadline=deadline)
        if (status != "READY"
                or local.cache_entry(cache, "current") != (current, body)):
            LOG.info("Radar readback not confirmed status=%s remaining=%.3f",status,deadline-time.monotonic())
            if (cache/"retry-after").is_file():
                retry=int(local.read(cache/"retry-after",24))
                if retry>pause:
                    local.atomic(hold,str(retry).encode())
            return None
    if time.monotonic() >= deadline or not enabled(scratch):
        return None
    local.atomic(hold, str(int(time.time()) + 61).encode())
    return linked


def stage(co, owner, started, parsed):
    """Return a candidate only. Normal final remote/lease checks decide publication."""
    began = time.monotonic()
    now = time.time()
    try:
        persistent=lifecycle.switched(owner.scratch)
        if not persistent and not START <= now < END:
            return None
        budget=SECONDS if persistent else min(SECONDS, END-now)
        result = candidate(co, owner, started, parsed, began+budget, persistent)
        LOG.info("Radar dual result=%s seconds=%.3f", "VERIFIED" if result else "SKIP", time.monotonic()-began)
        return result
    except Exception:
        LOG.info("Radar dual unavailable seconds=%.3f", time.monotonic()-began)
        return None
