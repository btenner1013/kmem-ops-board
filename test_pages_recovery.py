"""All GitHub and mutation calls are mock-only, including the successful rollback case."""
from datetime import datetime,timezone
from pathlib import Path
import hashlib
import tempfile
import time
from types import SimpleNamespace as NS
import unittest
from unittest.mock import patch
import pages_recovery as app
import radar_local as local
from test_radar_gif import VALID


class PagesRecovery(unittest.TestCase):
    def setUp(self):
        self.home = Path(self.enterContext(tempfile.TemporaryDirectory()))
        self.path = self.home/app.FILE
        self.path.write_bytes(app.ENABLED)
        (self.home/local.GIF).write_bytes(VALID)
        self.now = datetime(2026,12,30,20,36,12,tzinfo=timezone.utc)
        self.base = "a"*40
        self.final = "b"*40
        self.parent = "c"*40
        self.lease = "d"*40
        self.active = dict(baseSha=self.base, leaseId="001", owner="PRIMARY", state="ACTIVE")
        self.refs = {"HEAD":self.final,"HEAD^":self.lease,"HEAD^^":self.base,
                     self.final+"^":self.lease,self.base+"^":self.parent}
        self.json = {("HEAD^","updater_lease.json"):self.active}
        for ref,parent,when,key in [(self.base,self.parent,"2026-12-30T20:26:04Z","000"),
                                    (self.final,self.lease,"2026-12-30T20:36:10Z","001")]:
            self.json[(ref,"host_status.json")]=dict(updateStatus="OK",publishBaseSha=parent,activeRole="PRIMARY",
                                                    runCompletedUtc=when,heartbeatUtc=when)
            self.json[(ref,"updater_lease.json")]=dict(state="RELEASED",leaseId=key,owner="PRIMARY",releasedUtc=when)
            self.json[(parent,"updater_lease.json")]=dict(state="ACTIVE",leaseId=key,owner="PRIMARY")
        scratch=NS(path=self.home,sha=self.refs.get,read_json=lambda r,n:self.json[r,n])
        self.owner=NS(lease=self.active,lease_sha=self.lease,scratch=scratch)
        self.co=NS(role="PRIMARY",publish_reason="SCHEDULED",repo=NS(expected_remote=local.REMOTE),
                   cycle_started_monotonic=time.monotonic(),_radar_receipt=dict(
                       sha256=hashlib.sha256(VALID).hexdigest(),bytes=len(VALID),firstSeenUtc="2026-12-30T20:36:07Z"),
                   runtime_root=self.home,now_fn=lambda:self.now)
        self.run=dict(id=77,head_sha=self.base,head_branch="main",run_attempt=1,path=app.PATH,event="push",
                      status="completed",conclusion="failure",repository=dict(full_name=app.transport.REPOSITORY))
        self.job=dict(id=123,head_sha=self.base,run_id=77,run_attempt=1,status="completed",conclusion="failure",
                      check_run_url="https://api.github.com/"+app.PREFIX+"check-runs/123",
                      name="package",steps=[dict(name=app.UPLOAD,conclusion="failure")])
        self.issue=dict(annotation_level="failure",message="Failed to CreateArtifact: Artifact storage quota has been hit.")
        self.repo=dict(full_name=app.transport.REPOSITORY,visibility="public",default_branch="main",permissions=dict(admin=True))
        self.site=dict(public=True,build_type="workflow",html_url=app.ROOT)
        self.tip=self.final
        self.enterContext(patch.object(app.transport,"GH",Path(__file__)))
        self.read=self.enterContext(patch.object(app.transport,"_api",side_effect=self.api))
        self.change=self.enterContext(patch.object(app.transport,"_run",return_value=b""))
        self.scan=self.enterContext(patch.object(app,"scan_bytes",return_value="2026-12-30T20:32:00Z"))

    def api(self,path,folder,deadline):
        if path==app.PREFIX.rstrip("/"):return self.repo
        if not path.startswith(app.PREFIX):raise AssertionError(path)
        route=path[len(app.PREFIX):]
        if route==app.RUNS+"?branch=main&event=push&head_sha="+self.base+"&per_page=2":
            return dict(total_count=1,workflow_runs=[self.run])
        if route=="actions/runs/77/jobs?filter=latest&per_page=10":return dict(total_count=1,jobs=[self.job])
        if route=="check-runs/123/annotations?per_page=20":return [self.issue]
        if route=="git/ref/heads/main":return dict(object=dict(sha=self.tip))
        if route=="pages":
            return dict(build_type="legacy",source=dict(branch="main",path="/")) if self.change.called else self.site
        raise AssertionError(path)

    def recover(self):
        return app.after_push(self.co,self.owner,self.final)

    def test_confirmed_block_restores_only_source(self):
        self.assertEqual(self.recover(),"RESTORED")
        self.change.assert_called_once()
        args=self.change.call_args.args[0]
        self.assertEqual(args[1:],["api","--method","PUT",app.PREFIX+"pages","-f","build_type=legacy",
                                    "-f","source[branch]=main","-f","source[path]=/"])
        self.assertEqual(self.recover(),"COOLDOWN")
        self.change.assert_called_once()

    def test_disable(self):
        self.path.write_bytes(app.ENABLED.replace(b"true",b"false"))
        self.assertEqual(self.recover(),"OFF")
        self.read.assert_not_called()
        self.change.assert_not_called()

    def test_deploy_failure(self):
        self.job.update(name="publish",steps=[dict(name=app.DEPLOY,conclusion="failure")])
        self.assertEqual(self.recover(),"RESTORED")

    def test_unknown_error(self):
        self.issue["message"]="deployment interrupted"
        self.assertEqual(self.recover(),"NO_CONFIRMED_BLOCK")
        self.change.assert_not_called()

    def test_failed_setup_not_upload(self):
        self.job["steps"][0]["name"]="Run setup"
        self.assertEqual(self.recover(),"NO_CONFIRMED_BLOCK")
        self.change.assert_not_called()

    def test_ambiguous_put(self):
        self.change.side_effect=TimeoutError()
        self.assertEqual(self.recover(),"UNAVAILABLE")
        self.assertEqual(self.recover(),"COOLDOWN")
        self.change.assert_called_once()

    def test_get_timeout(self):
        self.read.side_effect=TimeoutError()
        self.assertEqual(self.recover(),"UNAVAILABLE")
        self.change.assert_not_called()

    def test_remote_moved(self):
        self.tip="9"*40
        self.assertEqual(self.recover(),"HELD")
        self.change.assert_not_called()

    def test_previous_lease_changed(self):
        self.json[self.parent,"updater_lease.json"]["leaseId"]="other"
        self.assertEqual(self.recover(),"UNCONFIRMED")
        self.read.assert_not_called()
        self.change.assert_not_called()

    def test_admin_required(self):
        self.repo["permissions"]["admin"]=False
        self.assertEqual(self.recover(),"HELD")
        self.change.assert_not_called()

    def test_private_repo(self):
        self.repo["visibility"]="private"
        self.assertEqual(self.recover(),"HELD")
        self.change.assert_not_called()

    def test_workflow_attempt(self):
        self.run['run_attempt']=2
        self.assertEqual(self.recover(),"NO_CONFIRMED_BLOCK")
        self.change.assert_not_called()

    def test_wrong_workflow(self):
        self.run['path']=".github/workflows/other.yml"
        self.assertEqual(self.recover(),"NO_CONFIRMED_BLOCK")
        self.change.assert_not_called()

    def test_old_frozen_image(self):
        self.scan.return_value="2026-12-30T19:10:00Z"
        self.assertEqual(self.recover(),"NO_CURRENT_GIT")
        self.read.assert_not_called()
        self.change.assert_not_called()


if __name__=="__main__":
    unittest.main()
