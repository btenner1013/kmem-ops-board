"""Opt out of one tracked GIF only after independent proof of the preceding Pages publication."""
from __future__ import annotations

import json
import logging
import os
from pathlib import Path
import re
import subprocess
import sys
import time
from datetime import datetime, timezone
import urllib.error
import urllib.request

if __name__ == "__main__":
    sys.path.insert(0, str(Path(__file__).resolve().parent))
import radar_fetch as fetch
import radar_local as local
import radar_shadow as transport


LOG = logging.getLogger("kmem-updater.radar")
SWITCH = "radar_retirement.json"
PERMIT = b'{"enabled":true,"mode":"pages-v1"}'
ROOT = "https://btenner1013.github.io/kmem-ops-board/"
HOLD = "radar-pages-guard-v1.hold"
BUDGET = 4.0


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args):
        raise ValueError("unexpected Pages redirect")


def child():
    # No token, client credentials or provider access. Only the public prior Pages heartbeat.
    sys.path.insert(0, str(Path(__file__).resolve().parent / ".github/kmem/scan-history"))
    from radar_scan import scan_utc
    data = sys.stdin.buffer.read(transport.MAX_BYTES + 1)
    if len(data) > transport.MAX_BYTES:
        return 1
    observation = scan_utc(data)
    if not observation:
        return 1
    url = ROOT + "host_status.json"
    request = urllib.request.Request(url, headers={"Accept": "application/json",
                                                 "Cache-Control": "no-cache",
                                                 "User-Agent": "KMEM-radar/1"})
    try:
        with urllib.request.build_opener(NoRedirect()).open(request, timeout=2.0) as reply:
            if reply.status != 200 or reply.geturl() != url:
                return 1
            body = reply.read(16385)
            if len(body) > 16384:
                return 1
            sys.stdout.buffer.write(observation.encode("ascii") + b"\n" + body)
    except urllib.error.HTTPError as err:
        with err:
            if err.code in (403, 429, 503) or err.headers.get("Retry-After"):
                until = fetch.cooldown(err.headers.get("Retry-After"), time.time())
                sys.stdout.buffer.write(b"HOLD " + str(until).encode())
            else:
                return 1
    return 0


def proof(data, deadline):
    safe = {"SYSTEMROOT", "WINDIR", "LOCALAPPDATA", "PATH", "TEMP", "TMP", "USERPROFILE"}
    remaining = deadline - time.monotonic()
    if remaining < 0.25:
        raise TimeoutError()
    return subprocess.run(
        [sys.executable, "-I", "-B", str(Path(__file__).resolve()), "--prior"],
        input=data, env={k: v for k, v in os.environ.items() if k.upper() in safe},
        stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, check=True, timeout=remaining,
        creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
    ).stdout


def stamp(text):
    if not isinstance(text, str) or not re.fullmatch(r"\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ", text):
        raise ValueError("bad time")
    return datetime.strptime(text, "%Y-%m-%dT%H:%M:%SZ").replace(tzinfo=timezone.utc)


def unique(pairs):
    result = dict(pairs)
    if len(result) != len(pairs):
        raise ValueError("ambiguous Pages response")
    return result


def verified(result, now, published, current, previous):
    observed, raw = result.split(b"\n", 1)
    served = json.loads(raw, object_pairs_hook=unique)
    record = served.pop("radarReceipt")
    scan = stamp(record["observedUtc"])
    seen = stamp(previous["firstSeenUtc"])
    completed = stamp(published["runCompletedUtc"])
    incoming = stamp(observed.decode("ascii"))
    received = stamp(current["firstSeenUtc"])
    # The previous image was fresh when published. It may reach 15 minutes
    # before the next scheduled update, so it is never used as current here.
    return (served == published and published["schemaVersion"] == 1
            and published["updateStatus"] == "OK" and not published.get("notamHandoff")
            and published["activeRole"] in ("PRIMARY", "BACKUP")
            and published["lastSuccessfulUpdateUtc"] == published["heartbeatUtc"] == published["runCompletedUtc"]
            and re.fullmatch("[a-f0-9]{40}", published["publishBaseSha"]) is not None
            and record == dict(observedUtc=record["observedUtc"], sha256=previous["sha256"],
                               bytes=previous["bytes"], firstSeenUtc=previous["firstSeenUtc"])
            and scan.second == incoming.second == 0
            and scan <= seen <= completed < received <= now and scan < incoming <= received
            and (completed - scan).total_seconds() <= 900 and (now - completed).total_seconds() <= 900
            and (now - received).total_seconds() <= 110 and (now - incoming).total_seconds() <= 780)


def eligible(co, owner, linked, deadline):
    scratch = owner.scratch
    if (co.role not in ("PRIMARY", "BACKUP") or co.repo.expected_remote != local.REMOTE
            or owner.lease.get("state") != "ACTIVE" or owner.lease.get("owner") != co.role
            or local.read(scratch.path / SWITCH, 128).strip() != PERMIT
            or co.cycle_started_monotonic is None or time.monotonic() - co.cycle_started_monotonic > 520
            or (stamp(owner.lease["expiresUtc"]) - co.now_fn()).total_seconds() < 120):
        return False
    current, previous = fetch.validate_records(json.dumps(linked).encode())
    prior = scratch.read_json("HEAD", local.MANIFEST)
    published = scratch.read_json("HEAD", "host_status.json")
    if (not prior or fetch.validate_records(json.dumps(prior).encode())[0] != previous
            or not published or scratch.read_json("HEAD", "updater_lease.json") != owner.lease
            or current != dict(co._radar_receipt, assetId=current["assetId"])):
        return False
    body = local.read(scratch.path / local.GIF, transport.MAX_BYTES)
    if not local.matches(current, body):
        return False
    hold = co.runtime_root / HOLD
    local.safe_path(hold)
    if hold.exists() and int(local.read(hold, 24)) > time.time():
        return False
    if time.monotonic() >= deadline:
        return False
    # An interrupted check or opaque GitHub CLI error keeps legacy delivery.
    local.atomic(hold, str(int(time.time()) + 3601).encode())
    site = transport._api("repos/" + transport.REPOSITORY + "/pages", co.runtime_root, deadline)
    if (site.get("public") is not True or site.get("build_type") != "workflow"
            or site.get("html_url") != ROOT):
        return False
    result = proof(body, deadline)
    if re.fullmatch(rb"HOLD [0-9]{1,20}", result):
        local.atomic(hold, result[5:])
        return False
    local.atomic(hold, str(int(time.time()) + 61).encode())
    return (time.monotonic() < deadline and verified(result, co.now_fn(), published, current, previous)
            and co.repo.sha("origin/main") == owner.lease_sha == scratch.sha("HEAD")
            and (stamp(owner.lease["expiresUtc"]) - co.now_fn()).total_seconds() > 100
            and time.monotonic() < deadline)


def permit(co, owner, linked):
    start = time.monotonic()
    try:
        return eligible(co, owner, linked, start + BUDGET)
    except Exception:
        LOG.info("Pages radar proof unavailable, retaining tracked delivery.")
        return False


if __name__ == "__main__":
    if sys.argv[1:] != ["--prior"]:
        raise SystemExit(2)
    try:
        raise SystemExit(child())
    except Exception:
        raise SystemExit(1)
