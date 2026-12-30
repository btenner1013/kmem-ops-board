"""Bounded, dual-delivery qualification. The legacy GIF remains authoritative."""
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

LOG = logging.getLogger("kmem-updater.radar")
NAME = "radar_manifest.json"
LIMIT = 12  # Eight retained receipts plus at most four additional dual publications.
SECONDS = 7.0
START = datetime(2026, 12, 30, 19, 15, tzinfo=timezone.utc).timestamp()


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


def candidate(co, owner, started, parsed, deadline):
    scratch = owner.scratch
    now = co.now_fn()
    if (not parsed or co.repo.expected_remote != "github.com/" + transport.REPOSITORY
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
    stop = directory / (transport.TAG + ".dual-stopped")
    if (not transport.GH.is_file() or stop.exists() or (directory / (transport.TAG + ".stopped")).exists()
            or deadline - time.monotonic() < 1):
        return None
    # Persistent before network I/O. Never retry a throttled, failed or
    # ambiguous transfer for the remainder of this finite qualification.
    stop.touch(exist_ok=False)
    assets = transport._assets(directory, deadline)
    if (not isinstance(assets, list) or len(assets) >= LIMIT
            or sum(a["size"] for a in assets) + len(body) > transport.MAX_TOTAL
            or any(a["name"] == name for a in assets)):
        return None
    transport._upload(body, name, directory, deadline)
    fresh = transport._assets(directory, deadline)
    if (not isinstance(fresh, list) or len(fresh) != len(assets)+1
            or sum(a["size"] for a in fresh) > transport.MAX_TOTAL
            or not {(a["name"], a["id"]) for a in assets} <= {(a["name"], a["id"]) for a in fresh}):
        return None
    new, = [a for a in fresh if a["name"] == name]
    if (not transport.verified_asset(new) or new["size"] != len(body)
            or any(a["id"] == new["id"] for a in assets)):
        return None
    current = dict(parsed, assetId=new["id"])
    linked = {"schemaVersion": 1, "current": current, "previous": prior[0] if prior else None}
    raw = json.dumps(linked).encode()
    with tempfile.TemporaryDirectory(dir=directory, prefix="radar-readback-") as tmp:
        from pathlib import Path
        cache = Path(tmp)
        if (fetch.hydrate(raw, cache, deadline=deadline) != "READY"
                or local.cache_entry(cache, "current") != (current, body)):
            return None
    if time.monotonic() >= deadline or time.time() >= fetch.EXPIRE:
        return None
    stop.unlink()
    return linked


def stage(co, owner, started, parsed):
    """Return a candidate only. Normal final remote/lease checks decide publication."""
    began = time.monotonic()
    now = time.time()
    if not START <= now < fetch.EXPIRE:
        return None
    try:
        result = candidate(co, owner, started, parsed, began + min(SECONDS, fetch.EXPIRE - now))
        LOG.info("Radar dual result=%s seconds=%.3f", "VERIFIED" if result else "SKIP", time.monotonic()-began)
        return result
    except Exception:
        LOG.info("Radar dual unavailable seconds=%.3f", time.monotonic()-began)
        return None
