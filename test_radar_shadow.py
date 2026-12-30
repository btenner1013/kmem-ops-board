"""Offline tests. No live release, network, settings or real radar needed."""
import hashlib
import json
from pathlib import Path
import subprocess
import tempfile
from types import SimpleNamespace
import unittest
from unittest.mock import patch

import radar_shadow as pilot
from test_radar_gif import VALID, OLDER


class ShadowTests(unittest.TestCase):
    def setUp(self):
        self.root = Path(self.enterContext(tempfile.TemporaryDirectory()))
        self.clock = self.enterContext(patch.object(pilot.time, "time", return_value=pilot.START + 60))
        self.cli = self.root / "fake-gh"
        self.cli.touch()
        self.enterContext(patch.object(pilot, "GH", self.cli))
        self.sha = "a" * 40
        self.repo = SimpleNamespace(expected_remote="github.com/" + pilot.REPOSITORY, repo_dir=self.root)
        self.owner = SimpleNamespace(repo=self.repo, runtime_root=self.root,
                                     cycle_started_monotonic=pilot.time.monotonic())
        self.tip = SimpleNamespace(origin_sha=self.sha)
        self.upload = "https://uploads.github.com/" + pilot.PREFIX + "/" + str(pilot.RELEASE_ID) + "/assets"
        self.release = dict(id=pilot.RELEASE_ID, target_commitish=pilot.TARGET, draft=False,
                            tag_name=pilot.TAG, prerelease=True, assets=[], immutable=False,
                            upload_url=self.upload + "{?name,label}")
        self.data = VALID
        self.sent = []
        self.requests = []
        self.files = []
        self.fail = None
        self.fail_at = 1
        self.run = self.enterContext(patch.object(pilot.subprocess, "run", side_effect=self.transport))

    @staticmethod
    def entry(data):
        sha = hashlib.sha256(data).hexdigest()
        return dict(name="radar-" + sha + ".gif", state="uploaded", id=123,
                    size=len(data), digest="sha256:" + sha)

    def transport(self, args, **kwargs):
        self.assertLessEqual(kwargs["timeout"], 6)
        self.assertIs(kwargs["stderr"], subprocess.DEVNULL)
        self.assertNotIn("GH_TOKEN", kwargs["env"])
        self.assertNotIn("GITHUB_TOKEN", kwargs["env"])
        self.assertEqual(kwargs["env"]["GH_PROMPT_DISABLED"], "1")
        if args[0] == "git":
            if "rev-parse" in args:
                return SimpleNamespace(stdout=((self.sha + "\n") * 2).encode())
            self.assertEqual(args[-1], self.sha + ":radar.gif")
            if "-s" in args:
                return SimpleNamespace(stdout=str(len(self.data)).encode())
            self.assertEqual(args[-2], "blob")
            return SimpleNamespace(stdout=self.data)
        self.assertEqual(args[0], str(self.cli))
        self.requests.append(args[3] if args[1] == "api" else args[2])
        if self.fail and len(self.requests) == self.fail_at:
            raise self.fail
        if args[1] == "api":
            self.assertEqual(args[3], "GET")
            self.assertEqual(args[4], pilot.PREFIX + "/tags/" + pilot.TAG)
            return SimpleNamespace(stdout=json.dumps(self.release).encode())
        self.assertEqual(args[1:4], ["release", "upload", pilot.TAG])
        self.assertEqual(args[5:], ["--repo", pilot.REPOSITORY])
        self.assertEqual(kwargs["input"], b"")
        item = self.entry(self.data)
        path = Path(args[4])
        self.assertEqual(path.name, item["name"])
        self.assertEqual(path.parent.parent, self.root.resolve())
        self.assertEqual(path.read_bytes(), self.data)
        self.files.append(path)
        self.sent.append(self.data)
        self.release["assets"].append(item)
        return SimpleNamespace(stdout=json.dumps(item).encode())

    def stage(self):
        return pilot.stage_confirmed(self.owner, self.tip, self.sha)

    def test_exact_commit_one_upload_duplicate_and_recovery(self):
        self.assertEqual(self.stage(), "STAGED")
        self.assertEqual(self.stage(), "UNCHANGED")
        self.data = OLDER
        self.assertEqual(self.stage(), "STAGED")
        self.assertEqual(self.sent, [VALID, OLDER])
        self.assertEqual(self.requests, ["GET", "upload", "GET", "GET", "GET", "upload", "GET"])
        self.assertFalse(any(p.parent.exists() for p in self.files))

    def test_expiry_and_replaced_tip_make_no_requests(self):
        self.clock.return_value = pilot.EXPIRE
        self.assertEqual(self.stage(), "INACTIVE")
        self.clock.return_value = pilot.START
        self.tip.origin_sha = "b" * 40
        self.assertEqual(self.stage(), "SUPERSEDED")
        self.tip.origin_sha = self.sha
        self.owner.cycle_started_monotonic -= 570
        self.assertEqual(self.stage(), "NO_BUDGET")
        self.run.assert_not_called()

    def test_missing_cli_and_corrupt_bytes_do_not_upload(self):
        with patch.object(pilot, "GH", self.root / "missing"):
            self.assertEqual(self.stage(), "NO_CLI")
        self.data = VALID[:-1]
        self.assertEqual(self.stage(), "UNAVAILABLE")
        self.assertEqual(self.requests, [])

    def test_timed_out_stage_stops_across_runs(self):
        self.fail = TimeoutError("no response")
        self.assertEqual(self.stage(), "UNAVAILABLE")
        self.fail = None
        self.assertEqual(self.stage(), "STOPPED")
        self.assertEqual(self.requests, ["GET"])

    def test_readback_timeout_does_not_reupload(self):
        self.fail_at = 3
        self.fail = subprocess.TimeoutExpired("gh", 1)
        self.assertEqual(self.stage(), "UNCONFIRMED")
        self.assertEqual(self.stage(), "STOPPED")
        self.assertEqual(self.requests, ["GET", "upload", "GET"])
        self.assertEqual(self.sent, [VALID])
        self.assertFalse(self.files[0].parent.exists())

    def test_upload_failure_removes_file_and_stops(self):
        self.fail_at = 2
        self.fail = subprocess.CalledProcessError(1, ["gh"])
        self.assertEqual(self.stage(), "UNAVAILABLE")
        self.assertEqual(self.stage(), "STOPPED")
        self.assertEqual(self.requests, ["GET", "upload"])
        self.assertFalse(list(self.root.glob("radar-pilot-*")))

    def test_trial_clock_and_six_scheduled_receipts_after_two_preflights(self):
        self.assertEqual(pilot.EXPIRE, 1798657800)
        self.assertEqual(pilot.SLOTS, 8)
        self.assertEqual(pilot.MAX_TOTAL, 16 * 1024 * 1024)
        self.release['assets'] = [self.entry(OLDER)] * 7
        self.clock.return_value = pilot.EXPIRE - 120
        self.assertEqual(self.stage(), "STAGED")
        self.assertEqual(self.stage(), "CAPACITY")
        self.assertEqual(self.sent, [VALID])

    def test_original_aggregate_limit_still_blocks_a_fifth_maximum_loop(self):
        self.release['assets'] = [dict(self.entry(OLDER), size=pilot.MAX_BYTES)] * 4
        self.assertEqual(self.stage(), "CAPACITY")
        self.assertEqual(self.sent, [])

    def test_misdirected_release_or_capacity_never_writes(self):
        for changes in [dict(id=-1), dict(tag_name="latest"), dict(target_commitish="main"),
                        dict(prerelease=False), dict(draft=True), dict(immutable=True),
                        dict(upload_url="https://other.invalid/"), dict(assets=[dict(name="install.apk")]),
                        dict(assets=[self.entry(OLDER)] * pilot.SLOTS)]:
            with self.subTest(changes=changes), patch.dict(self.release, changes):
                status = pilot._stage(VALID, self.root, pilot.time.monotonic() + 5)
                self.assertIn(status, {"WRONG_RELEASE", "UNEXPECTED_ASSETS", "CAPACITY"})
        self.assertEqual(self.requests, ["GET"] * 9)
