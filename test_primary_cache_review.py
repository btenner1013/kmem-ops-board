"""Offline inventory gates. No real updater runtime or external service."""
from datetime import datetime, timezone
import json
import logging
import os
import sys
from pathlib import Path
import tempfile
import time
from types import SimpleNamespace as NS
import unittest
from unittest.mock import Mock, patch

import kmem_updater as updater
import primary_cache_review as review
from test_kmem_updater import GitFixture, run_git


def markers():
    return "".join(f"2026-12-31T00:40:00Z INFO Generated update pushed sha={sha} "
                   "role=PRIMARY pushConfirmedUtc=2026-12-31T00:40:00Z weatherUpdated=True\n"
                   for sha in review.CONFIRMED)


@unittest.skipUnless(os.name == "nt", "Windows updater")
class Inventory(unittest.TestCase):
    def setUp(self):
        self.root = Path(self.enterContext(tempfile.TemporaryDirectory()))
        self.runtime = self.root / "updater-runtime"
        self.cache = self.root / "radar-delivery-v1"
        self.log = self.root / "logs" / "updater.log"
        for directory in (self.runtime, self.cache, self.log.parent):
            directory.mkdir()
        self.path = self.cache / ".kmem-radar-0123abc_.tmp"
        self.sha = "d"*40
        self.owner = NS(lease=dict(owner="PRIMARY", state="ACTIVE", baseSha=self.sha), code_sha=self.sha)
        self.co = NS(role="PRIMARY", force_failover=False, require_owned_cycle=False,
                     publish_reason="SCHEDULED", repo=NS(expected_remote=review.REMOTE),
                     feed_takeover_active=False, last_generated_notam_status="OK",
                     cycle_started_monotonic=time.monotonic(), now_fn=lambda:datetime.now(timezone.utc))
        self.status = dict(activeRole="PRIMARY", updateStatus="OK", publishReason="SCHEDULED",
                           publishBaseSha=review.BASE, heartbeatUtc="2026-12-31T02:36:10Z")
        self.log.write_text(markers())

    def sample(self, days=15):
        return review.inventory(self.root, time.time()+days*86400)

    def test_exact_metadata_only(self):
        self.path.write_bytes(b"x"*32)
        for slot in ("pending", "current", "previous", "seed", "retry-after", "manual.tmp"):
            (self.cache / slot).write_bytes(b"protected")
        for parent, name in (("radar-readback-1234abcd", "current"),
                             ("radar-temp-v1-abc_1234", "radar-"+"a"*64+".gif"),
                             ("scratch-abcd1234", "current")):
            directory = self.runtime / parent
            directory.mkdir()
            (directory / name).write_bytes(b"xyz")
        with patch.object(Path, "open", side_effect=AssertionError("opened file contents")):
            self.assertEqual(self.sample(13), "N=0 B=0")
            self.assertEqual(self.sample(), "N=3 B=38")
        self.assertEqual(self.path.read_bytes(), b"x"*32)

    def test_no_runtime_clones_or_mixed_directory(self):
        folder = self.runtime / "radar-readback-12345678"
        folder.mkdir()
        (folder / "current").touch()
        (folder / "retry-after").touch()
        other = self.runtime / "scratch-12345678"
        other.mkdir()
        (other / ".git").mkdir()
        original = os.scandir
        def checked(path):
            self.assertNotIn(other, (path, *path.parents))
            return original(path)
        with patch.object(os,"scandir",checked):
            self.assertEqual(self.sample(), "N=0 B=0")

    def test_too_many_and_busy_or_changed_hold(self):
        for i in range(33):
            (self.cache / f".kmem-radar-{i:08d}.tmp").touch()
        with self.assertRaises(ValueError):
            self.sample()
        self.path.touch()
        with patch.object(review,"leaves",side_effect=[[self.path], []]), self.assertRaises(ValueError):
            self.sample()
        with patch.object(review,"safe",side_effect=PermissionError), self.assertRaises(PermissionError):
            self.sample()

    def test_reparse_and_offline_hold(self):
        for bit in (0x400,0x1000,0x40000,0x400000):
            with patch.object(Path,"lstat",return_value=NS(st_file_attributes=bit)), self.assertRaises(ValueError):
                self.sample()

    def test_hard_link_hold(self):
        self.path.touch()
        os.link(self.path,self.cache/"protected")
        with self.assertRaises(ValueError):
            self.sample()

    def test_role_handovers_and_manual_skip(self):
        for key,value in (("role","BACKUP"),("force_failover",True),("publish_reason","HEARTBEAT_FAILOVER"),
                          ("require_owned_cycle",True),("last_generated_notam_status","FAILED")):
            with patch.object(self.co,key,value):
                self.assertFalse(review.eligible(self.co,self.owner,self.status))
        for key,value in (("notamHandoff",True),("updateStatus","ERROR"),("activeRole","BACKUP")):
            self.assertFalse(review.eligible(self.co,self.owner,{**self.status,key:value}))
        self.co.repo.expected_remote="elsewhere"
        self.assertFalse(review.eligible(self.co,self.owner,self.status))

    def test_no_matching_publisher_no_inventory(self):
        self.log.write_text(markers().replace("role=PRIMARY","role=BACKUP"))
        with patch.object(review,"local_root",return_value=self.root), patch.object(review,"inventory") as probe:
            with self.assertRaises(ValueError):
                review.observe(self.co,self.owner,self.status,NS(origin_sha=self.sha),self.sha,Mock())
            probe.assert_not_called()

    def test_superseded_push_cannot_scan(self):
        with patch.object(review,"local_root") as local, self.assertRaises(ValueError):
            review.observe(self.co,self.owner,self.status,NS(origin_sha="f"*40),self.sha,Mock())
        local.assert_not_called()

    def test_receipt_is_numeric_only_and_bound_to_next_publication(self):
        line = f"2026-12-31T02:36:19Z INFO KMEM-CACHE-v2 {self.sha} N=0 B=0\n"
        self.status["publishBaseSha"]="b"*40
        with patch.object(review,"local_root",return_value=self.root):
            for payload in (line*2, line.replace("B=0","B=100"), line.replace("B=0","B=0 private"),
                            line.replace(self.sha,"b"*40), line.replace("N=0","N=33")):
                self.log.write_text(markers()+payload)
                try:
                    self.assertFalse(review.receipt(self.co,self.owner,self.status))
                except ValueError:
                    pass
            self.log.write_text(markers()+"2026-12-31T02:36:19Z INFO KMEM-LOCAL-SIZE free=123456789\n"+line)
            self.assertEqual(review.receipt(self.co,self.owner,self.status),"KMEM-CACHE-v2: N=0 B=0")
            self.status["heartbeatUtc"]="2026-12-31T02:50:00Z"
            self.assertFalse(review.receipt(self.co,self.owner,self.status))

    def test_only_known_untracked_old_noncurrent_bytecode(self):
        folder = self.root / "__pycache__"
        folder.mkdir()
        old = "cpython-311" if sys.implementation.cache_tag!="cpython-311" else "cpython-310"
        for name in ("updater_git","host_health_history","unknown","atis_history"):
            (self.root / (name+".py")).touch()
            (folder / (name+"."+old+".pyc")).write_bytes(b"candidate")
            (folder / (name+"."+sys.implementation.cache_tag+".pyc")).touch()
        tracked = {"updater_git.py","host_health_history.py","unknown.py",
                   "__pycache__/host_health_history."+old+".pyc"}
        for age, expected in ((13,"N=0 B=0"),(15,"N=1 B=9")):
            self.assertEqual(review.inventory(self.root,time.time()+age*86400,self.root,tracked),expected)

    def test_git_alternates_refuse_before_any_command(self):
        info = self.root / ".git" / "objects" / "info"
        info.mkdir(parents=True)
        (info / "alternates").touch()
        with patch.object(review.subprocess,"run") as cmd, self.assertRaises(ValueError):
            review.footprint(self.root,self.sha)
        cmd.assert_not_called()

    def test_loose_pack_indexes_free_are_distinct_and_local(self):
        objects = self.root / ".git" / "objects"
        (objects / "ab").mkdir(parents=True)
        (objects / "pack").mkdir()
        (objects / "ab" / ("0"*38)).write_bytes(b"abc")
        for ext,size in [("pack",42),("idx",7),("rev",4),("tmp",13)]:
            (objects / "pack" / ("pack-"+"1"*40+"."+ext)).write_bytes(b"x"*size)
        tree = b"100644 blob a 9\tindex.html\000100644 blob b 17\tkmem_updater.py\000"
        with patch.object(review.subprocess,"run",return_value=NS(stdout=tree)) as cmd:
            files,counts=review.footprint(self.root,self.sha)
        self.assertEqual(files,{"index.html","kmem_updater.py"})
        self.assertEqual(counts[:4],(26,3,42,11))
        self.assertGreater(counts[-1],0)
        self.assertEqual(cmd.call_args.kwargs["env"]["GIT_ALLOW_PROTOCOL"],"")
        self.assertIn("--no-lazy-fetch",cmd.call_args.args[0])
        self.assertNotIn("GH_TOKEN",cmd.call_args.kwargs["env"])


@unittest.skipUnless(os.name == "nt", "Windows updater")
class Publication(GitFixture):
    def tearDown(self):
        # Close the fixture's Windows log handle before GitFixture tears down.
        self.doCleanups()
        super().tearDown()

    def test_normal_sync_post_release_review_then_one_trailer(self):
        # A bare file-only origin and synthetic weather exercise the real
        # fast-forward, coordinator, scratch, lease, push and cleanup paths.
        self.assertEqual(Path(run_git(self.primary,"remote","get-url","origin").stdout.strip()),
                         self.origin)
        self.enterContext(patch.object(updater, "verify_host_clock"))
        self.enterContext(patch.object(review, "REMOTE", None))
        self.enterContext(patch.object(review, "local_root", return_value=self.root))
        (self.root/"updater-runtime").mkdir()
        (self.root/"logs").mkdir()
        log=self.root/"logs"/"updater.log"
        log.write_text(markers())
        handler=logging.FileHandler(log)
        handler.setFormatter(logging.Formatter("2026-12-31T02:36:19Z %(levelname)s %(message)s"))
        self.addCleanup(handler.close)
        updater.LOGGER.addHandler(handler)
        self.addCleanup(updater.LOGGER.removeHandler,handler)
        self.addCleanup(updater.LOGGER.setLevel, updater.LOGGER.level)
        updater.LOGGER.setLevel(logging.INFO)
        repo=updater.GitRepository(self.primary,fetch_attempts=1)
        now=datetime(2026,12,31,2,36,tzinfo=timezone.utc)
        def deploy(minute):
            path=self.writer/"update_weather_local.py"
            text=path.read_text().replace("2026-08-28","2026-12-31").replace("04:00",f"02:{minute}")
            path.write_text(text)
        deploy("36")
        run_git(self.writer,"add","update_weather_local.py")
        (self.writer/"primary_cache_review.py").write_bytes(Path(review.__file__).read_bytes())
        (self.writer/"kmem_updater.py").write_text("# local fixture only\n")
        run_git(self.writer,"add","primary_cache_review.py","kmem_updater.py")
        self.push_writer_change("host_status.json",json.dumps(dict(activeRole="PRIMARY",updateStatus="OK",
            publishReason="SCHEDULED",publishBaseSha=review.BASE)))
        def cycle():
            return updater.UpdaterCoordinator(repo,"PRIMARY",self.runtime,now_fn=lambda:now).run_once()
        self.assertEqual(cycle(),updater.RESTART_AFTER_SYNC_EXIT)
        self.assertTrue((self.primary/"primary_cache_review.py").exists())
        def probe(root,stamp,*args):
            self.assertEqual(repo.read_json("HEAD","updater_lease.json")["state"],"RELEASED")
            self.assertEqual(repo.sha("HEAD"),repo.sha("origin/main"))
            return review_inventory(root,stamp,*args)
        review_inventory=review.inventory
        with patch.object(review,"inventory",side_effect=probe) as scan:
            self.assertEqual(cycle(),0)
            scan.assert_called_once()
            self.assertIn("KMEM-CACHE-v2",log.read_text())
            self.assertIn("KMEM-LOCAL-SIZE tracked=",log.read_text())
            self.assertNotIn("KMEM-CACHE",run_git(self.primary,"log","-1","--format=%B").stdout)
            self.assertEqual(cycle(),0)
            self.assertEqual(scan.call_count,1)
        commits=run_git(self.primary,"log","-4","--format=%B").stdout
        self.assertEqual(commits.count("KMEM-CACHE-v2: N=0 B=0"),1)
        self.assertNotRegex(commits,r"free=|loose=|packed=|tracked=|KMEM-LOCAL-SIZE")
        self.assertEqual(commits.count("KMEM weather update"),2)
        self.assertEqual(commits.count("KMEM updater lease"),2)
        self.assertNotIn("KMEM-CACHE",(self.primary/"weather.json").read_text())
        self.assertNotIn("KMEM-CACHE",(self.primary/"host_status.json").read_text())
        self.assertEqual(repo.status_lines(),[])
        with patch.object(review,"receipt",side_effect=OSError), patch.object(review,"observe",side_effect=OSError):
            self.assertEqual(cycle(),0)
        self.assertEqual(repo.read_json("HEAD","updater_lease.json")["state"],"RELEASED")
        self.assertNotIn("KMEM-CACHE",run_git(self.primary,"log","-1","--format=%B").stdout)
