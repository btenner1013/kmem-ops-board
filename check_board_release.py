"""Run Board release checks locally or in CI. Only --publish may push."""

import argparse
from pathlib import Path
import re
import subprocess
import sys


ROOT = Path(__file__).resolve().parent
BOARD = "btenner1013/kmem-ops-board"
ORIGINS = {
    prefix + BOARD + suffix
    for prefix in ("https://github.com/", "git@github.com:", "ssh://git@github.com/")
    for suffix in ("", ".git")
}
WEATHER_SUITES = (
    "test_board_release", "test_radar_gif", "test_radar_local", "test_radar_delivery",
    "test_atis_history", "test_atis_operations", "test_atis_runway_fallback", "test_metar_selection",
    "test_taf_current", "test_taf_alert_continuity",
    "test_wx_alert_horizon", "test_wx_alert_timing", "test_wx_current_priority", "test_wx_summary",
)


def git_output(*args):
    return subprocess.run(
        ["git", *args], cwd=ROOT, check=True, stdout=subprocess.PIPE, text=True,
    ).stdout.strip()


def clean_head():
    if Path(git_output("rev-parse", "--show-toplevel")).resolve() != ROOT:
        raise RuntimeError("Run publication from the Board repository.")
    if git_output("remote", "get-url", "--push", "--all", "origin") not in ORIGINS:
        raise RuntimeError("Expected one canonical KMEM Ops Board push URL on origin.")
    if git_output("status", "--porcelain=v1", "--untracked-files=all", "--ignore-submodules=none"):
        raise RuntimeError("Publication requires a clean working tree and index.")
    commit = git_output("rev-parse", "--verify", "HEAD^{commit}")
    if not re.fullmatch(r"[0-9a-f]{40}", commit) or commit == "0" * 40:
        raise RuntimeError("Could not identify the commit to test.")
    return commit


def check_release(publish=False):
    tested = clean_head() if publish else None
    tests = sorted(str(path.relative_to(ROOT)) for path in (ROOT / "tests").glob("*.test.mjs"))
    if not tests or not (ROOT / "tests" / "weather-snapshot-regression.test.mjs").is_file():
        raise RuntimeError("Required Board weather tests are missing.")
    subprocess.run(["node", "--test", *tests], cwd=ROOT, check=True)
    subprocess.run([sys.executable, "-B", "-m", "unittest", "-b", *WEATHER_SUITES], cwd=ROOT, check=True)
    # This suite exits directly, so importing it during unittest discovery would end that runner.
    subprocess.run([sys.executable, "-B", "test_wx_alerts.py"], cwd=ROOT, check=True)
    subprocess.run(["node", "tests/weather-snapshot-browser.mjs"], cwd=ROOT, check=True)

    if publish:
        if clean_head() != tested:
            raise RuntimeError("HEAD changed during checks. Run the checks again.")
        subprocess.run(
            ["git", "push", "--no-follow-tags", "origin", f"{tested}:refs/heads/main"],
            cwd=ROOT, check=True,
        )


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__, allow_abbrev=False)
    parser.add_argument("--publish", action="store_true", help="Push the clean, tested commit to origin/main.")
    args = parser.parse_args()
    try:
        check_release(args.publish)
    except (OSError, RuntimeError, subprocess.CalledProcessError) as error:
        sys.exit(f"Board release stopped. {error}")
