"""Exercise the manual Board release gate without running Git or publishing."""

import subprocess
import unittest
from unittest import mock

import check_board_release as release


HEAD = "1" * 40
ORIGIN = "https://github.com/btenner1013/kmem-ops-board.git"


def checkout(head=HEAD, origin=ORIGIN, status=""):
    return [str(release.ROOT), origin, status, head]


class BoardReleaseTests(unittest.TestCase):
    def setUp(self):
        self.git = self.enterContext(mock.patch.object(release, "git_output"))
        self.run = self.enterContext(mock.patch.object(release.subprocess, "run"))
        self.git.side_effect = checkout() * 2

    def commands(self):
        for call in self.run.call_args_list:
            self.assertTrue(call.kwargs["check"])
        return [call.args[0] for call in self.run.call_args_list]

    def test_default_runs_all_four_checks_without_git(self):
        release.check_release()
        self.git.assert_not_called()
        node, python, standalone, browser = self.commands()
        self.assertEqual(node[:2], ["node", "--test"])
        self.assertTrue(any(name.endswith("weather-snapshot-regression.test.mjs") for name in node))
        for suite in ("test_atis_operations", "test_metar_selection", "test_taf_current",
                      "test_taf_alert_continuity", "test_wx_alert_timing"):
            self.assertIn(suite, python)
        self.assertNotIn("test_wx_alerts", python)
        self.assertEqual(standalone[-1], "test_wx_alerts.py")
        self.assertEqual(browser, ["node", "tests/weather-snapshot-browser.mjs"])

    def test_failure_in_any_suite_stops_publication(self):
        for index in range(4):
            with self.subTest(index=index):
                self.git.side_effect = checkout() * 2
                self.run.reset_mock()
                self.run.side_effect = [None] * index + [subprocess.CalledProcessError(1, "test")]
                with self.assertRaises(subprocess.CalledProcessError):
                    release.check_release(publish=True)
                self.assertEqual(len(self.commands()), index + 1)
                self.assertFalse(any(cmd[0] == "git" for cmd in self.commands()))

    def test_dirty_changed_or_unverified_checkout_never_pushes(self):
        for responses in [
            checkout(status=" M index.html"), checkout(origin="other"), checkout(head=""),
            checkout() + checkout(head="2" * 40), checkout() + checkout(status="?? extra.txt"),
            checkout() + checkout(origin=ORIGIN + "\nother"),
        ]:
            with self.subTest(responses=responses):
                self.git.side_effect = responses
                self.run.reset_mock()
                with self.assertRaises(RuntimeError):
                    release.check_release(publish=True)
                self.assertFalse(any(cmd[0] == "git" for cmd in self.commands()))

    def test_explicit_publication_uses_only_the_tested_commit_and_main(self):
        release.check_release(publish=True)
        commands = self.commands()
        self.assertEqual(len(commands), 5)
        self.assertEqual(commands[-1], ["git", "push", "--no-follow-tags", "origin", HEAD + ":refs/heads/main"])
