"""Reproduce the December 2026 KMEM backfill using an existing local Git archive.

Run manually for verification only. No fetching, live provider access, host
configuration or publishing. Only the previously published atis_history.json
blobs are eligible. Never write the publisher's atis_history.json.
"""

from __future__ import annotations

import argparse
import hashlib
import json
import re
import subprocess
from datetime import datetime, timedelta
from pathlib import Path

import atis_history as history


def archived_records(path: Path, sha: str, cutoff: datetime):
    git = ["git", "--no-lazy-fetch", "--no-optional-locks", "-C", str(path)]
    commits = subprocess.check_output([
        *git, "log", "--first-parent", "--format=%H", "--since=" + cutoff.isoformat(),
        sha, "--", "atis_history.json",
    ], text=True).splitlines()
    if not commits:
        raise ValueError("No archived ATIS history at the pinned revision")
    # The per-report records in successive snapshots overlap. Read a single
    # blob at a time, collapsing repeated copies before the canonical merge.
    seen = set()
    with subprocess.Popen([*git, "cat-file", "--batch"], stdin=subprocess.PIPE,
                          stdout=subprocess.PIPE) as child:
        for commit in commits:
            child.stdin.write(f"{commit}:atis_history.json\n".encode("ascii"))
            child.stdin.flush()
            header = child.stdout.readline().split()
            if len(header) != 3 or header[1] != b"blob" or int(header[2]) > 2_000_000:
                raise ValueError(f"Missing or oversized ATIS history in {commit}")
            archive = json.loads(child.stdout.read(int(header[2])))
            if child.stdout.read(1) != b"\n" or archive.get("station") != "KMEM":
                raise ValueError(f"Unexpected archive in {commit}")
            for row in archive["records"]:
                observed = history._as_utc(row["observedZ"])
                if not observed or observed < cutoff:
                    continue
                key = json.dumps(row, sort_keys=True)
                if key not in seen:
                    seen.add(key)
                    yield public_record(row)
        child.stdin.close()
        if child.wait() != 0:
            raise ValueError("Incomplete Git archive")


def public_record(row: dict) -> dict:
    """Allow only previously published, fully timestamped KMEM broadcasts."""
    raw = row["raw"]
    providers = row["sources"]
    if (row["station"] != "KMEM" or row["variant"] not in {"COMBINED", "ARR", "DEP"}
            or not history._as_utc(row["firstSeenZ"])
            or not isinstance(providers, list) or not providers
            or not set(providers) <= {"ATIS_INFO_API", "ATIS_RELAY"}
            or not re.fullmatch(r"K?MEM (?:ARR |DEP )?ATIS INFO [A-Z] \d{4}Z(?: SPECIAL)?\."
                                r"[ A-Z0-9'()+,./-]{25,3000}ADVS? YOU HAVE INFO [A-Z]\.?", raw)
            or re.search(r"\b(?:PASSWORD|TOKEN|SECRET|HTTP|WWW|EMAIL|PHONE)\b|"
                         r"\b\d{3}[- .]?\d{3}[- .]?\d{4}\b", raw)):
        raise ValueError("Unexpected public ATIS content. Review the local source before seeding.")
    return {field: row[field] for field in (
        "station", "observedZ", "letter", "variant", "raw", "firstSeenZ", "sources"
    )}


def build_seed(repository: Path) -> str:
    tip = history.BACKFILL_COMMIT
    now = history.BACKFILL_AS_OF
    rows = archived_records(repository, tip, now - timedelta(days=30))
    merged = history.merge_atis_history({"records": list(rows)}, [], now_z=now)
    if not merged.archive["records"] or merged.warning or merged.pruned:
        raise ValueError("Invalid archived records or coverage")
    header = {"station": "KMEM", "sourceCommit": tip, "asOfZ": history._zulu(now)}
    # One complete broadcast per line makes the seed reviewable in Git.
    return (json.dumps(header)[:-1] + ', "records": [\n'
            + ",\n".join(json.dumps(record) for record in merged.archive["records"]) + "\n]}\n")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("repository", type=Path, help="Existing full Board repository")
    parser.add_argument("--create", action="store_true", help="Create a missing seed. Never replace it.")
    args = parser.parse_args()
    payload = build_seed(args.repository)
    digest = hashlib.sha256(payload.encode("utf-8")).hexdigest()
    print(f"{len(json.loads(payload)['records'])} public KMEM records, SHA-256 {digest}")
    if digest != history.BACKFILL_DIGEST:
        raise SystemExit("Incomplete or unexpected archive. No file was created.")
    target = Path(__file__).resolve().parent / history.BACKFILL_PATH
    if args.create:
        target.parent.mkdir(exist_ok=True)
        with target.open("x", encoding="utf-8", newline="\n") as stream:
            stream.write(payload)
    elif target.read_text(encoding="utf-8") != payload:
        raise SystemExit("The checked-in seed differs from the local archive")


if __name__ == "__main__":
    main()
