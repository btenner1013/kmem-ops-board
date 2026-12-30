"""Offline radar materialization and one-shot standby verification."""
import hashlib
import json
from pathlib import Path
import sys
import tempfile
import time
from types import SimpleNamespace
import unittest
from unittest.mock import Mock, patch

import radar_local as local
from test_radar_gif import VALID, OLDER


def record(data, asset, age=60):
    return {"assetId": asset, "sha256": hashlib.sha256(data).hexdigest(), "bytes": len(data),
            "firstSeenUtc": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime(time.time() - age))}


class LocalRadarTests(unittest.TestCase):
    def setUp(self):
        base = Path(self.enterContext(tempfile.TemporaryDirectory())).resolve()
        self.root = base / "board"
        self.root.mkdir()
        self.runtime = base / "runtime" / "scratch"
        self.cache = local.local_cache(self.root, self.runtime)
        self.path = self.root / local.GIF
        self.current = record(VALID, 3)
        self.previous = record(OLDER, 2, 600)
        self.manifest = self.root / local.MANIFEST
        self.raw = json.dumps({"schemaVersion": 1, "current": self.current, "previous": self.previous}).encode()
        self.manifest.write_bytes(self.raw)
        self.repo = SimpleNamespace(repo_dir=self.root, expected_remote=local.REMOTE)
        self.tip = "a" * 40
        self.outcome = SimpleNamespace(origin_sha=self.tip)
        self.checkout = self.enterContext(patch.object(local, "checkout", return_value=(self.tip, None)))
        self.fetch = SimpleNamespace(EXPIRE=time.time() + 30, hydrate=Mock(side_effect=self.deliver))
        self.enterContext(patch.dict(sys.modules, {"radar_fetch": self.fetch}))

    def deliver(self, raw, cache, *, deadline):
        self.assertEqual(self.raw, raw)
        self.assertGreater(deadline, time.monotonic())
        self.assertLessEqual(deadline, time.monotonic() + 6)
        local.store(cache, "current", self.current, VALID)

    def sync(self):
        return local.after_sync(self.repo, self.runtime, self.outcome)

    def tracked(self):
        self.path.write_bytes(VALID)
        self.checkout.return_value = (self.tip, local.blob_id(VALID))

    def test_tracked_seed_and_mismatch_are_read_only(self):
        self.tracked()
        self.assertEqual(self.sync(), "SEEDED")
        self.assertEqual(local.cache_entry(self.cache, "seed"), (self.current, VALID))
        self.path.write_bytes(OLDER)
        self.assertEqual(self.sync(), "GIT_ONLY")
        self.assertEqual(self.path.read_bytes(), OLDER)
        self.fetch.hydrate.assert_not_called()

    def test_skipped_preparation_and_duplicate_after_reload(self):
        self.assertEqual(self.sync(), "INSTALLED")
        mtime = self.path.stat().st_mtime_ns
        self.assertEqual(self.sync(), "CURRENT")
        self.assertEqual(self.path.stat().st_mtime_ns, mtime)
        self.assertEqual(self.path.read_bytes(), VALID)
        self.fetch.hydrate.assert_called_once()

    def test_failure_fallback_and_current_recovery(self):
        local.store(self.cache, "previous", self.previous, OLDER)
        self.fetch.hydrate.side_effect = TimeoutError()
        self.assertEqual(self.sync(), "FALLBACK")
        stamp = self.path.stat().st_mtime_ns
        self.assertEqual(self.sync(), "RETAINED")
        self.assertEqual(self.path.stat().st_mtime_ns, stamp)
        self.assertEqual(self.path.read_bytes(), OLDER)
        self.fetch.hydrate.side_effect = self.deliver
        self.assertEqual(self.sync(), "INSTALLED")
        self.assertEqual(self.path.read_bytes(), VALID)

    def test_startup_rejects_stale_current_or_previous_without_refreshing_age(self):
        with patch.object(local.time, "time", return_value=time.time() + 901):
            self.assertEqual(local.prepare(self.root, self.runtime, startup=True), "STALE")
        self.fetch.hydrate.assert_not_called()
        local.store(self.cache, "previous", self.previous, OLDER)
        self.fetch.hydrate.side_effect = TimeoutError()
        with patch.object(local.time, "time", return_value=time.time() + 400):
            self.assertEqual(local.prepare(self.root, self.runtime, startup=True), "STALE")
        self.assertFalse(self.path.exists())

    def test_missing_tracked_requires_exact_git_blob(self):
        (self.root / ".git").mkdir()
        self.checkout.return_value = (self.tip, local.blob_id(VALID))
        with patch.object(local, "git", side_effect=[str(len(VALID)).encode(), OLDER]):
            self.assertEqual(local.prepare(self.root, self.runtime, startup=True), "UNPINNED")
        self.assertFalse(self.path.exists())
        with patch.object(local, "git", side_effect=[str(len(VALID)).encode(), VALID]):
            self.assertEqual(local.prepare(self.root, self.runtime, startup=True), "RESTORED")
        self.assertEqual(self.path.read_bytes(), VALID)
        self.fetch.hydrate.assert_not_called()

    def test_no_manifest_or_present_legacy_never_calls_delivery(self):
        self.manifest.unlink()
        self.assertEqual(local.prepare(self.root, self.runtime, startup=True), "NO_MANIFEST")
        self.path.write_bytes(VALID)
        self.assertEqual(local.prepare(self.root, self.runtime), "PRESENT")
        self.fetch.hydrate.assert_not_called()

    def test_archive_refuses_wrong_id_and_accepts_pinned_previous(self):
        local.store(self.cache, "current", dict(self.current, assetId=123), VALID)
        self.fetch.hydrate.side_effect = TimeoutError()
        self.assertEqual(local.prepare(self.root, self.runtime), "MISSING")
        self.assertFalse(self.path.exists())
        local.store(self.cache, "previous", self.previous, OLDER)
        self.assertEqual(local.prepare(self.root, self.runtime), "FALLBACK")
        self.assertEqual(self.path.read_bytes(), OLDER)

    def test_concurrent_file_appearance_does_not_overwrite(self):
        def race(*args, **kwargs):
            self.deliver(*args, **kwargs)
            self.path.write_bytes(OLDER)
        self.fetch.hydrate.side_effect = race
        with self.assertRaises(ValueError):
            self.sync()
        self.assertEqual(self.path.read_bytes(), OLDER)
        self.assertFalse(list(self.root.glob(".kmem-radar-*.tmp")))

    def test_rollback_or_manifest_change_rejects_swap(self):
        self.checkout.side_effect = [(self.tip, None), (self.tip, local.blob_id(OLDER))]
        with self.assertRaises(ValueError):
            self.sync()
        self.assertFalse(self.path.exists())

    def test_once_marker_before_empty_standby_fetch_and_cleanup(self):
        self.tracked()
        marker = self.cache / "standby-v1.attempted"
        def proof(raw, folder, **kwargs):
            self.assertTrue(marker.is_file())
            self.assertEqual(list(folder.iterdir()), [])
            self.deliver(raw, folder, **kwargs)
        self.fetch.hydrate.side_effect = proof
        with self.assertLogs("kmem-updater.radar", "INFO") as logs:
            self.assertEqual(local.verify_standby(self.repo, self.runtime), "VERIFIED")
        self.assertIn("cold=VERIFIED", logs.output[0])
        self.assertEqual(list(self.cache.iterdir()), [marker])
        self.assertEqual(local.verify_standby(self.repo, self.runtime), "ALREADY_ATTEMPTED")
        self.fetch.hydrate.assert_called_once()

    def test_standby_fallback_is_not_current(self):
        self.tracked()
        self.fetch.hydrate.side_effect = lambda raw, cache, **kw: local.store(cache, "previous", self.previous, OLDER)
        self.assertEqual(local.verify_standby(self.repo, self.runtime), "UNCONFIRMED")
        self.assertEqual(self.path.read_bytes(), VALID)

    def test_failed_standby_proof_does_not_retry_or_log_transport_text(self):
        self.tracked()
        self.fetch.hydrate.side_effect = TimeoutError("private diagnostic")
        with self.assertLogs("kmem-updater.radar", "INFO") as logs:
            self.assertEqual(local.verify_standby(self.repo, self.runtime), "UNAVAILABLE")
        self.assertNotIn("private diagnostic", str(logs.output))
        self.assertEqual(local.verify_standby(self.repo, self.runtime), "ALREADY_ATTEMPTED")
        self.fetch.hydrate.assert_called_once()

    def test_standby_rejects_dev_expiry_no_time_and_mismatch(self):
        self.tracked()
        with patch.object(self.repo, "expected_remote", None):
            self.assertEqual(local.verify_standby(self.repo, self.runtime), "SKIPPED")
        with patch.object(self.fetch, "EXPIRE", time.time() - 1):
            self.assertEqual(local.verify_standby(self.repo, self.runtime), "SKIPPED")
        self.assertEqual(local.verify_standby(self.repo, self.runtime, deadline=time.monotonic()), "SKIPPED")
        self.path.write_bytes(OLDER)
        self.assertEqual(local.verify_standby(self.repo, self.runtime), "SKIPPED")
        self.fetch.hydrate.assert_not_called()
        self.assertFalse(self.cache.exists())
