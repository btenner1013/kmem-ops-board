"""Offline fixtures for bounded dual publication and a completely empty cache."""
from datetime import datetime, timedelta, timezone
import hashlib
import json
from pathlib import Path
import tempfile
import time
from types import SimpleNamespace as NS
import unittest
from unittest.mock import patch
import radar_delivery as driver
import radar_fetch as fetch
import radar_local as local
import radar_shadow as api
from test_radar_gif import VALID, OLDER


def desc(body, at, asset):
    return dict(sha256=hashlib.sha256(body).hexdigest(), bytes=len(body),
                firstSeenUtc=at.strftime("%Y-%m-%dT%H:%M:%SZ"), assetId=asset)


def meta(d):
    return dict(id=d["assetId"], state="uploaded", name="radar-"+d["sha256"]+".gif",
                size=d["bytes"], digest="sha256:"+d["sha256"])


class DualTests(unittest.TestCase):
    def setUp(self):
        self.home = Path(self.enterContext(tempfile.TemporaryDirectory()))
        self.cache = self.home / "empty"
        self.start = datetime(2026, 12, 30, 19, 25, 40, tzinfo=timezone.utc)
        self.now = self.start + timedelta(seconds=23)
        self.clock = self.enterContext(patch.object(time, "time", return_value=self.now.timestamp()))
        self.data = desc(VALID, self.now, 14)
        self.old = desc(OLDER, self.now - timedelta(seconds=600), 12)
        self.link = dict(schemaVersion=1, current=self.data, previous=self.old)
        self.raw = json.dumps(self.link).encode()
        self.line = "KMEM-RADAR-v1 {firstSeenUtc} {bytes} {sha256}".format(**self.data)
        self.body = self.enterContext(patch.object(fetch, "read_asset", return_value=VALID))
        self.sha = "a"*40
        self.lease = dict(owner="PRIMARY", state="ACTIVE", expiresUtc="2026-12-30T19:45:40Z")
        self.owner = NS(scratch=NS(path=self.home, sha=lambda r:self.sha,
                                  read_json=lambda *a:self.lease), lease=self.lease, lease_sha=self.sha)
        self.co = NS(role="PRIMARY", runtime_root=self.home, now_fn=lambda:self.now,
                     cycle_started_monotonic=time.monotonic(), publish_reason="SCHEDULED",
                     repo=NS(sha=lambda ref:self.sha, expected_remote=local.REMOTE),
                     last_generated_notam_status="OK")
        (self.home/local.GIF).write_bytes(VALID)
        (self.home/local.MANIFEST).write_text(json.dumps(dict(schemaVersion=1, current=self.old, previous=None)))
        self.enterContext(patch.object(api, "GH", self.home/local.GIF))
        self.assets = self.enterContext(patch.object(api, "_assets", side_effect=[[meta(self.old)],
                                                                                 [meta(self.old),meta(self.data)]]))
        self.upload = self.enterContext(patch.object(api, "_upload"))

    def stage(self):
        return driver.stage(self.co, self.owner, self.start, driver.receipt(self.line))

    def resolve(self, raw=None):
        return fetch.hydrate(raw or self.raw, self.cache, deadline=time.monotonic()+6)

    def test_create_and_read_back_exact_gif(self):
        self.assertEqual(self.stage(),self.link)
        self.upload.assert_called_once()
        self.body.assert_called_once()
        self.assertEqual(json.loads((self.home/local.MANIFEST).read_bytes())["current"],self.old)

    def test_original_receipt_on_recovery_and_duplicate(self):
        self.assertEqual(self.resolve(),"READY")
        self.clock.return_value += 110
        self.assertEqual(self.resolve(),"CACHED")
        self.assertEqual(local.cache_entry(self.cache,"current"), (self.data,VALID))
        self.body.assert_called_once()

    def test_ambiguous_or_invalid_generator_receipt(self):
        for bad in (self.line+"\n"+self.line,self.line+" unsafe",None,{},self.line[:-1]):
            self.assertIsNone(driver.receipt(bad))
        self.line=self.line.replace(self.data["sha256"],self.old["sha256"])
        self.assertIsNone(self.stage())
        self.upload.assert_not_called()

    def test_missing_corrupt_or_wrong_data_retains_previous(self):
        local.store(self.cache,"previous",self.old,OLDER)
        for bad in (b"",VALID[:-3],OLDER,b"bad"*2000):
            self.body.return_value=bad
            self.assertEqual(self.resolve(),"INVALID")
            self.assertEqual(local.cache_entry(self.cache,"previous"),(self.old,OLDER))
        self.body.side_effect=TimeoutError
        self.assertEqual(self.resolve(),"UNAVAILABLE")
        self.assertFalse((self.cache/"current").exists())

    def test_cold_timeout_or_throttle_survives_restart(self):
        self.body.return_value=b"HOLD "+str(int(self.now.timestamp())+800).encode()
        self.assertEqual(self.resolve(),"COOLDOWN")
        self.clock.return_value+=700
        self.assertEqual(self.resolve(),"COOLDOWN")
        self.body.assert_called_once()
        self.clock.return_value+=110
        self.body.return_value=VALID
        self.assertEqual(self.resolve(),"READY")

    def test_timestamp_and_bad_metadata_cannot_load(self):
        for dt in (-5, 901):
            self.clock.return_value=self.now.timestamp()+dt
            self.assertEqual(self.resolve(),"STALE")
        self.assertEqual(self.resolve(b'{"x":0,"x":1}'),"INVALID")
        self.body.assert_not_called()

    def test_old_cannot_replace_new(self):
        self.assertEqual(self.resolve(),"READY")
        self.assertEqual(self.resolve(json.dumps(dict(schemaVersion=1,current=self.old,previous=None)).encode()),
                         "REGRESSION")
        self.body.assert_called_once()

    def test_changed_tip_or_lease_owner_ignored(self):
        self.co.repo.sha=lambda ref:"b"*40
        self.assertIsNone(self.stage())
        self.co.repo.sha=lambda ref:self.sha
        self.co.role="BACKUP"
        self.assertIsNone(self.stage())
        self.upload.assert_not_called()

    def test_standby_takeover_if_owner(self):
        self.lease["owner"]=self.co.role="BACKUP"
        self.co.publish_reason="HEARTBEAT_FAILOVER"
        self.assertEqual(self.stage(),self.link)

    def test_interrupted_or_partial_upload_never_becomes_current(self):
        self.assets.side_effect=[[],[]]
        self.assertIsNone(self.stage())
        self.assertIsNone(self.stage())
        self.upload.assert_called_once()
        self.body.assert_not_called()

    def test_existing_orphan_cannot_win(self):
        self.assets.side_effect=[[meta(self.data)]]
        self.assertIsNone(self.stage())
        self.upload.assert_not_called()

    def test_corrupt_readback_blocks_link(self):
        self.body.return_value=OLDER
        self.assertIsNone(self.stage())
        self.assertIsNone(self.stage())
        self.body.assert_called_once()

    def test_expiry_handoff_and_late_run(self):
        self.clock.return_value=fetch.EXPIRE
        self.assertIsNone(self.stage())
        self.clock.return_value=self.now.timestamp()
        self.co.publish_reason="NOTAM_DEGRADED_TAKEOVER"
        self.assertIsNone(self.stage())
        self.co.publish_reason="SCHEDULED"
        self.co.cycle_started_monotonic-=520
        self.assertIsNone(self.stage())
        self.assets.assert_not_called()

    def test_deadline_and_budget(self):
        self.assertGreater(fetch.cooldown("120",1000),1119)
        self.assertGreater(fetch.cooldown("Wed, 30 Dec 2026 19:39:00 GMT",self.now.timestamp()),self.now.timestamp()+700)
        self.assets.side_effect=[[meta(self.old)]*driver.LIMIT]
        self.assertIsNone(self.stage())
        self.upload.assert_not_called()

    def cold(self, bodies, raw=None):
        site=self.home/"archive"
        site.mkdir()
        (site/local.MANIFEST).write_bytes(raw or self.raw)
        self.body.side_effect=bodies
        result=local.materialize(site,self.cache,portable=True,startup=True)
        return result, (site/local.GIF).read_bytes() if (site/local.GIF).is_file() else None

    def test_cold_missing_current_downloads_verified_previous_only(self):
        self.assertEqual(self.cold([b"MISSING",OLDER]),("FALLBACK",OLDER))
        self.assertEqual(self.body.call_count,2)
        self.assertEqual(self.body.call_args_list[0].args[1],self.body.call_args_list[1].args[1])
        self.assertEqual(local.cache_entry(self.cache,"previous"),(self.old,OLDER))
        self.assertFalse((self.cache/"current").exists())
        self.body.side_effect=[VALID]
        self.assertEqual(self.resolve(),"READY")
        self.assertEqual(local.cache_entry(self.cache,"current"),(self.data,VALID))

    def test_cold_truncated_current_uses_prior_with_real_age(self):
        self.assertEqual(self.cold([VALID[:-1],OLDER]),("FALLBACK",OLDER))
        self.assertEqual(local.cache_entry(self.cache,"previous")[0]["firstSeenUtc"],self.old["firstSeenUtc"])

    def test_cold_bad_current_and_mismatched_previous_fail_closed(self):
        self.assertEqual(self.cold([b"MISSING",VALID]),("MISSING",None))
        self.assertEqual(self.body.call_count,2)

    def test_cold_throttled_does_not_query_previous(self):
        self.assertEqual(self.cold([b"HOLD 1893999900",OLDER]),("MISSING",None))
        self.assertEqual(self.body.call_count,1)

    def test_cold_expired_previous_is_not_retrieved(self):
        self.clock.return_value+=301
        self.assertEqual(self.cold([b"MISSING",OLDER]),("STALE",None))
        self.assertEqual(self.body.call_count,1)

    def test_cold_missing_current_with_no_previous(self):
        self.assertEqual(self.cold([b"MISSING"],json.dumps(dict(self.link,previous=None)).encode()),
                         ("MISSING",None))
        self.assertEqual(self.body.call_count,1)
