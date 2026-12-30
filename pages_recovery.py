"""One fail-closed Pages source recovery, never an updater, always after a confirmed push."""
from __future__ import annotations
import logging
import re
import sys
import time
from pathlib import Path
from radar_retirement import ROOT, stamp
import radar_local as local
import radar_shadow as transport

LOG = logging.getLogger("kmem-updater.radar")
ENABLED = b'{"enabled":true,"mode":"pages-auto-recovery-v1"}'
FILE = "pages-auto-recovery.json"
PATH = ".github/workflows/kmem-pages.yml"
PREFIX = "repos/" + transport.REPOSITORY + "/"
RUNS = "actions/workflows/kmem-pages.yml/runs"
HOLD = "pages-auto-recovery-v1.hold"
BUDGET = 10.0
BLOCK = re.compile(r"artifact storage quota (?:has been hit|(?:has been )?exceeded)|"
                   r"spending limit needs to be increased|"
                   r"(?:spending limit|actions storage budget) (?:has been |was )?(?:reached|exceeded)", re.I)
UPLOAD = "Run actions/upload-pages-artifact@7b1f4a764d45c48632c6b24a0339c27f5614fb0b"
DEPLOY = "Run actions/deploy-pages@d6db90164ac5ed86f2b6aed7e0febac5b3c0c03e"


def denied(get, base):
    query = RUNS + "?branch=main&event=push&head_sha=" + base + "&per_page=2"
    response = get(query)
    if response["total_count"] != 1:
        return False
    run, = response["workflow_runs"]
    if (run["path"] != PATH or run["repository"]["full_name"] != transport.REPOSITORY
            or run["head_sha"] != base or run["head_branch"] != "main" or run["event"] != "push"
            or run["status"] != "completed" or run["conclusion"] != "failure"
            or run["run_attempt"] != 1 or type(run["id"]) is not int or run["id"] <= 0):
        return False
    jobs = get(f"actions/runs/{run['id']}/jobs?filter=latest&per_page=10")
    if not 1 <= len(jobs["jobs"]) == jobs["total_count"] <= 2:
        return False
    failed = [j for j in jobs["jobs"] if j["conclusion"] == "failure"]
    if len(failed) != 1:
        return False
    job, = failed
    if (job["head_sha"] != base or job["run_id"] != run["id"] or job["run_attempt"] != 1
            or job["status"] != "completed" or type(job["id"]) is not int or job["id"] <= 0):
        return False
    step = [s["name"] for s in job["steps"] if s["conclusion"] == "failure"]
    valid = {"package": UPLOAD, "publish": DEPLOY}
    if job["name"] not in valid or step != [valid[job["name"]]]:
        return False
    check = re.fullmatch(re.escape("https://api.github.com/" + PREFIX) + r"check-runs/([1-9][0-9]*)",
                         job["check_run_url"])
    if not check:
        return False
    annotations = get(f"check-runs/{check[1]}/annotations?per_page=20")
    return bool(isinstance(annotations, list) and
                any(x["annotation_level"] == "failure" and BLOCK.search(x["message"]) for x in annotations)
                and get(query) == response)


def scan_bytes(body):
    directory = str(Path(__file__).resolve().parent / ".github/kmem/scan-history")
    sys.path.insert(0, directory)
    try:
        from radar_scan import scan_utc
        return scan_utc(body)
    finally:
        sys.path.remove(directory)


def recovery(co, owner, published, deadline):
    scratch = owner.scratch
    switch = scratch.path / FILE
    if (not switch.is_file() or local.read(switch, 128).strip() != ENABLED
            or co.repo.expected_remote != local.REMOTE or co.role not in ("PRIMARY", "BACKUP")
            or co.publish_reason not in ("SCHEDULED", "HEARTBEAT_FAILOVER") or not transport.GH.is_file()
            or co.cycle_started_monotonic is None or time.monotonic()-co.cycle_started_monotonic > 510):
        return "OFF"
    lease = owner.lease
    base = lease["baseSha"]
    if (not all(re.fullmatch("[0-9a-f]{40}", s) for s in (base, published, owner.lease_sha))
            or lease["owner"] != co.role or lease["state"] != "ACTIVE"
            or scratch.sha("HEAD") != published or scratch.sha("HEAD^") != owner.lease_sha
            or scratch.sha("HEAD^^") != base or scratch.read_json("HEAD^", "updater_lease.json") != lease):
        return "UNCONFIRMED"
    for commit in (base, published):
        released = scratch.read_json(commit, "updater_lease.json")
        host = scratch.read_json(commit, "host_status.json")
        parent = scratch.sha(commit + "^")
        active = scratch.read_json(parent, "updater_lease.json")
        if (not host or not released or not active or host.get("notamHandoff") or host["updateStatus"] != "OK"
                or released["state"] != "RELEASED" or active["state"] != "ACTIVE"
                or host["publishBaseSha"] != parent or active["leaseId"] != released["leaseId"]
                or host["activeRole"] != released["owner"] or released["owner"] != active["owner"]
                or host["heartbeatUtc"] != host["runCompletedUtc"] or released["releasedUtc"] != host["heartbeatUtc"]
                or not 0 <= (co.now_fn()-stamp(host["heartbeatUtc"])).total_seconds() <= 1200):
            return "UNCONFIRMED"
    receipt = co._radar_receipt
    body = local.read(scratch.path / local.GIF, transport.MAX_BYTES)
    if not receipt or not local.matches(receipt, body):
        return "NO_CURRENT_GIT"
    scan = stamp(scan_bytes(body))
    if not scan <= stamp(receipt["firstSeenUtc"]) <= co.now_fn():
        return "NO_CURRENT_GIT"
    hold = co.runtime_root / HOLD
    local.safe_path(hold)
    if hold.exists() and int(local.read(hold, 24)) > time.time():
        return "COOLDOWN"
    if time.monotonic()>=deadline or (co.now_fn()-scan).total_seconds()>720:
        return "NO_CURRENT_GIT"
    local.atomic(hold, str(int(time.time()) + 3601).encode())
    def get(path):
        return transport._api((PREFIX + path).rstrip("/"), co.runtime_root, deadline)
    if not denied(get, base):
        local.atomic(hold, str(int(time.time()) + 61).encode())
        return "NO_CONFIRMED_BLOCK"
    repo = get("")
    pages = get("pages")
    if (repo["full_name"] != transport.REPOSITORY or repo["visibility"] != "public"
            or repo["default_branch"] != "main" or repo["permissions"]["admin"] is not True
            or pages["build_type"] != "workflow" or pages["public"] is not True or pages["html_url"] != ROOT
            or local.read(switch, 128).strip() != ENABLED
            or get("git/ref/heads/main")["object"]["sha"] != published
            or time.monotonic() + 1.25 >= deadline or (co.now_fn()-scan).total_seconds() > 750):
        return "HELD"
    # One request only. Leave the one-hour cooldown intact even on an ambiguous acknowledgement.
    transport._run([str(transport.GH), "api", "--method", "PUT", PREFIX + "pages",
                    "-f", "build_type=legacy", "-f", "source[branch]=main", "-f", "source[path]=/"],
                   co.runtime_root, deadline)
    check = get("pages")
    if check["build_type"] == "legacy" and check["source"] == {"branch":"main","path":"/"}:
        return "RESTORED"
    return "UNCONFIRMED"


def after_push(co, owner, published):
    try:
        result = recovery(co, owner, published, time.monotonic()+BUDGET)
    except Exception:
        result = "UNAVAILABLE"
    if result != "OFF":
        LOG.info("Pages recovery status=%s", result)
    return result
