"""Offline, synthetic GitHub metadata only. All subprocess/transport calls are stubbed."""
from datetime import datetime, timedelta, timezone
from pathlib import Path
import json
import time
import unittest
from unittest.mock import patch
import radar_delivery as d
import radar_lifecycle as life
import radar_shadow as api
import test_radar_delivery as dual


def tagged(record,sha,stamp):
    info=dual.meta(record)
    label=life.label(sha)
    return dict(info,label=label,created_at=stamp,updated_at=stamp,uploader={"login":life.OWNER},
                browser_download_url=f"https://github.com/{api.REPOSITORY}/releases/download/{api.TAG}/{info['name']}",
                url=f"https://api.github.com/{api.PREFIX}/assets/{info['id']}")


def iso(dt):
    return dt.strftime("%Y-%m-%dT%H:%M:%SZ")


class Cases(unittest.TestCase):
    stage=dual.DualTests.stage

    def setUp(self):
        dual.DualTests.setUp(self)
        self.switch.write_bytes(life.PERMIT)
        self.expiry=self.home/life.EXPIRY
        self.expiry.write_bytes(life.OPT_IN)
        self.start=datetime(2027,1,1,1,2,10,tzinfo=timezone.utc)
        self.now=self.start+timedelta(seconds=23)
        self.clock.return_value=self.now.timestamp()
        self.lease.update(expiresUtc=iso(self.now+timedelta(minutes=19)))
        self.data=dual.desc(dual.VALID,self.now,114)
        self.old=dual.desc(dual.OLDER,self.now-timedelta(minutes=10),12)
        self.link=dict(schemaVersion=1,current=self.data,previous=self.old)
        self.line="KMEM-RADAR-v1 {firstSeenUtc} {bytes} {sha256}".format(**self.data)
        self.initial=dual.opening(self.old)
        a=self.initial[1]
        second=dict(assetId=a['id'],sha256=a['digest'][7:],bytes=a['size'],
                    firstSeenUtc=iso(self.now-timedelta(minutes=20)))
        self.prior=[self.old,second]
        self.saved=json.dumps(dict(schemaVersion=1,current=self.old,previous=second)).encode()
        (self.home/d.NAME).write_bytes(self.saved)
        self.created=tagged(self.data,self.sha,iso(self.now))
        self.co.repo.repo_dir=self.home
        self.hold=self.home/'kmem-temp-v1.hold'
        self.remote=self.enterContext(patch.object(api,"_api",side_effect=self.fake_api))
        self.sub=self.enterContext(patch.object(api,"_run",side_effect=self.fake_process))
        self.ancestors=['b'*40,'c'*40,'d'*40,'e'*40]
        self.temp=[tagged(dict(assetId=150+i,sha256=f"{200+i:064x}",bytes=4500),sha,
                          iso(self.now-timedelta(minutes=40-10*i))) for i,sha in enumerate(self.ancestors)]
        self.expired=[]
        self.staged=[]
        self.tip=self.sha
        self.has_ancestry=True
        self.commit_switch=life.PERMIT
        self.remote_data=self.temp[0]
        self.mock_lease=dict(owner="BACKUP",state="ACTIVE",
                             acquiredUtc=iso(self.now-timedelta(minutes=41)),
                             expiresUtc=iso(self.now-timedelta(minutes=21)))
        self.with_assets(self.initial)

    def with_assets(self,assets,after=None):
        self.assets.side_effect=[assets,after if after is not None else assets+[self.created]]

    def fake_api(self,path,_cwd,_deadline):
        if path==f"{api.PREFIX}/assets/{self.temp[0]['id']}":return self.remote_data
        if path=="repos/"+api.REPOSITORY+"/git/ref/heads/main":
            return {"object":{"type":"commit","sha":self.tip}}
        raise AssertionError("unrecognized API target")

    def fake_process(self,args,cwd,deadline):
        if args[0]=="git":
            if "rev-list" in args:
                chain=[self.sha]+(self.ancestors if self.has_ancestry else [])
                return ('\n'.join(chain)+'\n').encode()
            if args[-1]==self.ancestors[0]+":"+life.SWITCH:return self.commit_switch
            if args[-1]==self.ancestors[0]+":updater_lease.json":return json.dumps(self.mock_lease).encode()
            if args[-1]==self.sha+":"+d.NAME:return self.saved
        elif args[1:4]==["release","upload",api.TAG]:
            path,sep,tag=args[4].partition("#")
            self.assertEqual(Path(path).name,path)
            self.staged.append(((Path(cwd)/path).read_bytes(),sep+tag,args[5:]))
            return b""
        elif args[1:4]==["api","--method","DELETE"]:
            self.expired.append(args[4])
            return b""
        raise AssertionError("unrecognized local command")

    def test_unlimited_time_requires_exact_explicit_switch(self):
        self.switch.write_bytes(d.PERMIT)
        self.assertIsNone(self.stage())
        self.switch.write_bytes(life.PERMIT+b"x")
        self.assertIsNone(self.stage())
        self.assets.assert_not_called()
        self.switch.write_bytes(life.PERMIT)
        self.assertEqual(self.stage(),self.link)
        self.assertEqual(self.staged,[(dual.VALID,"#"+life.LABEL+self.sha,["--repo",api.REPOSITORY])])
        self.assertFalse(self.expired)
        self.assertEqual((self.home/d.NAME).read_bytes(),self.saved)
        self.assertIsNone(self.stage())
        self.body.assert_called_once()
        self.upload.assert_not_called()
        self.assertLessEqual(self.body.call_args.args[-1]-time.monotonic(),7)

    def test_one_expired_transfer_only(self):
        self.with_assets(self.initial+self.temp,self.initial+self.temp[1:]+[self.created])
        self.assertEqual(self.stage(),self.link)
        self.assertEqual(self.expired,[api.PREFIX+"/assets/150"])
        self.assertEqual(len(self.staged),1)
        self.assertEqual(self.body.call_args.args[-1], self.assets.call_args.args[-1])
        self.assertLessEqual(self.body.call_args.args[-1],self.assets.call_args_list[0].args[-1]+5)

    def timed_rotation(self,maintenance,transfer,*,rotate=True):
        # Reproduce the 23:36 split (upload present, manifest unchanged) with
        # synthetic durations. No real sleep or service access.
        start=self.co.cycle_started_monotonic
        original=self.initial+self.temp
        final=self.initial+(self.temp[1:] if rotate else self.temp)+[self.created]
        if not rotate:
            self.expiry.write_bytes(b'{"enabled":false}')
        with patch.object(time,"monotonic",return_value=start) as timer:
            def inventory(_folder,deadline):
                if self.assets.call_count==1:
                    timer.return_value+=0.5
                    return original
                timer.return_value+=transfer-1
                return final
            def process(args,cwd,deadline):
                if "DELETE" in args:
                    timer.return_value+=maintenance
                return self.fake_process(args,cwd,deadline)
            def readback(record,deadline):
                timer.return_value+=0.5
                return dual.VALID
            self.assets.side_effect=inventory
            self.sub.side_effect=process
            self.body.side_effect=readback
            result=self.stage()
            self.assertEqual(len(self.staged),1)
            self.assertEqual(len(self.expired),int(rotate))
            self.assertEqual(self.assets.call_count,2)
            self.assertAlmostEqual(self.assets.call_args.args[-1]-start,
                                   7+min(maintenance,5) if rotate else 7)
            return result

    def test_rotation_leaves_normal_transfer_budget(self):
        self.assertEqual(self.timed_rotation(3.0,5.0),self.link)
        self.body.assert_called_once()
        self.assertEqual(int(self.hold.read_bytes()),int(self.now.timestamp())+61)

    def test_expiry_credit_is_capped(self):
        self.assertIsNone(self.timed_rotation(5.6,6.7))
        self.assertEqual((self.home/d.NAME).read_bytes(),self.saved)

    def test_no_extra_time_when_no_cleanup(self):
        self.assertIsNone(self.timed_rotation(0,7.3,rotate=False))
        self.assertEqual((self.home/d.NAME).read_bytes(),self.saved)

    def test_expiry_does_not_disable_tracked_recovery(self):
        self.expiry.write_bytes(b'{"enabled":false}')
        self.with_assets(self.initial+self.temp)
        self.assertEqual(self.stage(),self.link)
        self.assertFalse(self.expired)
        self.remote.assert_not_called()

    def test_prior_pilot_labels_dates_and_owner_are_protected(self):
        a=self.temp[0]
        changes=[dict(label=None),dict(label="pilot"),dict(uploader={"login":"other"}),
                 dict(url="https://invalid.example"),dict(browser_download_url="https://invalid.example"),
                 dict(created_at="2026-12-30T20:00:00Z"),dict(updated_at=iso(self.now)),
                 dict(state="new"),dict(digest="sha256:"+"e"*64)]
        for change in changes:
            with self.subTest(k=next(iter(change))):
                self.assertIsNone(life.victim(self.initial+[dict(a,**change)]+self.temp[1:],self.prior))
        self.assertIsNone(life.victim(self.initial+self.temp[:3],self.prior))
        self.assertIsNone(life.victim(self.initial[:-1],self.prior))
        self.assertIsNone(life.victim(self.initial[1:]+self.temp,self.prior))
        self.assertFalse(self.expired)

    def test_both_pins_protected_even_on_orphan_storm(self):
        a=self.temp[0]
        anchor=dict(assetId=a["id"],sha256=a["digest"][7:],bytes=a["size"],firstSeenUtc=iso(self.now))
        for records in ([anchor,self.prior[1]],[self.prior[0],anchor]):
            self.assertIsNone(life.victim(self.initial+self.temp,records))

    def test_recent_or_not_yet_superseded_untouched(self):
        a=dict(self.temp[0],created_at=iso(self.now-timedelta(minutes=34)),
               updated_at=iso(self.now-timedelta(minutes=34)))
        self.assertIsNone(life.victim(self.initial+[a]+self.temp[1:],self.prior))
        self.assertIsNone(life.victim(self.initial+self.temp,[self.prior[0],
            dict(self.prior[1],firstSeenUtc=self.temp[0]["created_at"])]))

    def refusal(self):
        self.with_assets(self.initial+self.temp)
        self.assertIsNone(self.stage())
        self.assertEqual(self.expired,[])
        self.assertEqual(self.staged,[])
        self.assertEqual((self.home/d.NAME).read_bytes(),self.saved)

    def test_lease_loss(self):
        self.tip="c"*40
        self.refusal()

    def test_replaced_asset_not_deleted(self):
        self.remote_data=dict(self.temp[0],label=life.label("4"*40))
        self.refusal()

    def test_not_historical_ancestor(self):
        self.has_ancestry=False
        self.refusal()

    def test_inactive_historical_lease(self):
        self.mock_lease.update(state="RELEASED")
        self.refusal()

    def test_qualification_owner_is_not_disposable(self):
        self.commit_switch=d.PERMIT
        self.refusal()

    def test_server_time_ahead_of_publisher_is_not_an_expiry_authorization(self):
        # 21:57:27Z GitHub time vs a 21:57:08Z publisher completion.
        ahead=iso(self.now+timedelta(seconds=19))
        self.created.update(created_at=ahead,updated_at=ahead)
        self.assertFalse(life.owned(self.created))
        self.assertEqual(self.stage(),self.link)
        self.assertEqual(self.link['current']['firstSeenUtc'],iso(self.now))

    def test_upload_time_boundaries(self):
        import kmem_updater
        self.assertEqual(kmem_updater.HOST_CLOCK_MAX_SKEW_SECONDS,30)
        for seconds in (-31,-30,0,19,30,31):
            with self.subTest(seconds=seconds):
                stamp=iso(self.now+timedelta(seconds=seconds))
                item=dict(self.created,created_at=stamp,updated_at=stamp)
                self.assertEqual(life.uploaded(item,self.sha,iso(self.now)),abs(seconds)<=30)
                self.assertFalse(life.uploaded(item,'d'*40,iso(self.now)))

    def test_missing_disposable_label_rejects_readback(self):
        self.created["label"]=None
        self.assertIsNone(self.stage())
        self.body.assert_not_called()
        self.assertEqual(len(self.staged),1)
        self.assertFalse(self.expired)

    def test_full_without_eligible_victim_skips(self):
        extra=[dual.meta(dict(assetId=200+i,sha256=f"{500+i:064x}",bytes=10000)) for i in range(12)]
        self.with_assets(self.initial+extra)
        self.assertIsNone(self.stage())
        self.assertFalse(self.expired or self.staged)

    def test_backoff_across_reboot_and_longer_public_throttle(self):
        until=int(self.now.timestamp())+7200
        self.body.return_value=b"HOLD "+str(until).encode()
        self.assertIsNone(self.stage())
        self.assertEqual(int(self.hold.read_bytes()),until)
        self.clock.return_value+=3700
        self.assertIsNone(self.stage())
        self.assertEqual(len(self.staged),1)
        self.body.assert_called_once()

    def test_onetime_budget_recovers(self):
        self.assets.side_effect=TimeoutError()
        self.assertIsNone(self.stage())
        self.assertEqual(int(self.hold.read_bytes()),int(self.now.timestamp())+3601)
        self.assertIsNone(self.stage())
        self.assets.assert_called_once()

    def test_wrong_role_and_backup_recovery(self):
        self.co.role="BACKUP"
        self.co.publish_reason="HEARTBEAT_FAILOVER"
        self.assertIsNone(self.stage())
        self.assets.assert_not_called()
        self.lease['owner']="BACKUP"
        self.assertEqual(self.stage(),self.link)

if __name__=="__main__":unittest.main()
