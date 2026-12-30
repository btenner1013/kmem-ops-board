"""Offline guard coverage. No release, provider, Git mutation or external connection."""
from datetime import datetime, timedelta, timezone
from pathlib import Path
import hashlib
import json
import tempfile
import time
from types import SimpleNamespace as NS
import unittest
from unittest.mock import patch
import radar_retirement as guard
import radar_local as local
from test_radar_gif import VALID, OLDER


class Retirement(unittest.TestCase):
    def setUp(self):
        self.home = Path(self.enterContext(tempfile.TemporaryDirectory()))
        self.now = datetime(2026, 12, 30, 20, 36, 12, tzinfo=timezone.utc)
        self.clock = self.enterContext(patch.object(time, "time", return_value=self.now.timestamp()))
        self.lease = dict(owner="PRIMARY", state="ACTIVE", expiresUtc=self.stamp(1160))
        self.tip = "f"*40
        self.head = self.tip
        self.before = dict(sha256=hashlib.sha256(OLDER).hexdigest(), bytes=len(OLDER),
                           firstSeenUtc=self.stamp(-620), assetId=111)
        self.cur = dict(sha256=hashlib.sha256(VALID).hexdigest(), bytes=len(VALID),
                        firstSeenUtc=self.stamp(-10), assetId=222)
        self.pub = dict(schemaVersion=1, activeRole="PRIMARY", updateStatus="OK", lastSuccessfulUpdateUtc=self.stamp(-600),
                        heartbeatUtc=self.stamp(-600), runCompletedUtc=self.stamp(-600), publishBaseSha="a"*40)
        self.link = dict(schemaVersion=1, current=self.cur, previous=self.before)
        self.source = dict(self.pub, radarReceipt=dict(observedUtc="2026-12-30T20:18:00Z",
                             **{k:v for k,v in self.before.items() if k!="assetId"}))
        self.data = {"updater_lease.json":self.lease, "host_status.json":self.pub,
                     local.MANIFEST:dict(schemaVersion=1,current=self.before,previous=None)}
        scratch = NS(path=self.home, read_json=lambda _,name:self.data[name], sha=lambda ref:self.tip)
        self.owner = NS(scratch=scratch, lease_sha=self.tip, lease=self.lease)
        self.co = NS(role="PRIMARY", repo=NS(expected_remote=local.REMOTE,sha=lambda ref:self.head),
                     runtime_root=self.home, cycle_started_monotonic=time.monotonic(), now_fn=lambda:self.now,
                     _radar_receipt={k:v for k,v in self.cur.items() if k!="assetId"})
        self.permit = self.home/guard.SWITCH
        self.permit.write_bytes(guard.PERMIT)
        (self.home/local.GIF).write_bytes(VALID)
        self.site = self.enterContext(patch.object(guard.transport,"_api",
            return_value=dict(build_type="workflow", public=True, html_url=guard.ROOT)))
        self.scan = b"2026-12-30T20:32:00Z"
        self.proof = self.enterContext(patch.object(guard,"proof",side_effect=lambda *_:
                 self.scan+b"\n"+json.dumps(self.source).encode()))

    def stamp(self, offset):
        return (self.now+timedelta(seconds=offset)).strftime("%Y-%m-%dT%H:%M:%SZ")

    def ok(self):
        return guard.permit(self.co,self.owner,self.link)

    def test_prior_age_measured_at_original_publication(self):
        self.assertTrue(self.ok())
        self.proof.assert_called_once()

    def test_replay(self):
        self.source["publishBaseSha"]="2"*40
        self.assertFalse(self.ok())

    def test_regressed_input(self):
        self.scan=b"2026-12-30T20:17:00Z"
        self.assertFalse(self.ok())

    def test_unknown_scan(self):
        self.scan=b""
        self.assertFalse(self.ok())

    def test_relabelled_predecessor(self):
        self.source["radarReceipt"]["firstSeenUtc"]=self.stamp(-3)
        self.assertFalse(self.ok())

    def test_previous_owner_changed(self):
        self.data[local.MANIFEST]["current"]=dict(self.before,assetId=456)
        self.assertFalse(self.ok())
        self.site.assert_not_called()

    def test_release_corrupt(self):
        (self.home/local.GIF).write_bytes(VALID[:-1])
        self.assertFalse(self.ok())
        self.site.assert_not_called()

    def test_wrong_role(self):
        self.co.role="BACKUP"
        self.assertFalse(self.ok())
        self.site.assert_not_called()

    def test_backup_after_recovery(self):
        self.co.role=self.lease["owner"]="BACKUP"
        self.assertTrue(self.ok())

    def test_concurrent_update(self):
        self.head="9"*40
        self.assertFalse(self.ok())

    def test_old_branch(self):
        self.site.return_value["build_type"]="legacy"
        self.assertFalse(self.ok())
        self.proof.assert_not_called()

    def test_throttled(self):
        self.proof.side_effect=lambda *_:("HOLD "+str(int(self.now.timestamp()+2000))).encode()
        self.assertFalse(self.ok())
        self.clock.return_value+=600
        self.assertFalse(self.ok())
        self.site.assert_called_once()

    def test_quota(self):
        self.site.side_effect=PermissionError()
        self.assertFalse(self.ok())
        self.assertFalse(self.ok())
        self.site.assert_called_once()

    def test_expired_lease(self):
        self.lease["expiresUtc"]=self.stamp(4)
        self.assertFalse(self.ok())
        self.site.assert_not_called()

    def test_remote_disable(self):
        self.permit.write_bytes(b'{"enabled":false,"mode":"pages-v1"}')
        self.assertFalse(self.ok())
        self.site.assert_not_called()

    def test_duplicate_key(self):
        self.proof.side_effect=lambda *_:self.scan+b'\n{"schemaVersion":1,'+json.dumps(self.source).encode()[1:]
        self.assertFalse(self.ok())

    def test_stale_previous_deployment(self):
        self.now+=timedelta(minutes=7)
        self.assertFalse(self.ok())

    def test_confirmed_git_copy_is_not_proof_of_release_delivery(self):
        self.source["radarReceipt"]["deliveredBy"]="git"
        self.assertFalse(self.ok())

    def test_original_scan_expired_before_published(self):
        self.source["radarReceipt"]["observedUtc"]="2026-12-30T20:02:00Z"
        self.assertFalse(self.ok())

    def test_timeout(self):
        self.proof.side_effect=TimeoutError()
        self.assertFalse(self.ok())


if __name__=="__main__":
    unittest.main()
