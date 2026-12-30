"""In-memory HTTP requests and simulated release hydration. No listener or external calls."""
from datetime import datetime,timezone
from io import BytesIO
from pathlib import Path
from types import SimpleNamespace as NS
from unittest.mock import patch
import hashlib
import json
import os
import tempfile
import time
import unittest
import zipfile

import radar_loopback as app
from test_radar_gif import VALID,OLDER


def descriptor(image, when, aid):
    return {"sha256":hashlib.sha256(image).hexdigest(),"bytes":len(image),
            "firstSeenUtc":when,"assetId":aid}


def receive(viewer, path="/radar.gif?t=987", method="GET"):
    class Socket:
        def __init__(self):
            self.response = bytearray()
        def makefile(self, *_):
            return BytesIO((method+" "+path+" HTTP/1.0\r\nHost: localhost\r\n\r\n").encode())
        def sendall(self, body):
            self.response.extend(body)
    sock=Socket()
    with patch.object(app.Handler, "log_message"):
        app.Handler(sock,("127.0.0.1",1212),NS(viewer=viewer),directory=str(viewer.root))
    headers, body = sock.response.split(b"\r\n\r\n",1)
    return int(headers.split()[1]), headers.decode(), bytes(body)


class TestLoopback(unittest.TestCase):
    def setUp(self):
        self.home = Path(self.enterContext(tempfile.TemporaryDirectory()))
        self.root = self.home/"tree"
        self.root.mkdir()
        (self.root/".git").mkdir()
        self.cache = self.home/"data"
        self.gif = self.root/app.local.GIF
        self.gif.write_bytes(OLDER)
        self.manifest = self.root/app.local.MANIFEST
        self.a = descriptor(VALID,"2026-12-30T20:36:07Z",41)
        self.b = descriptor(OLDER,"2026-12-30T20:26:20Z",30)
        self.raw=json.dumps(dict(schemaVersion=1,current=self.a,previous=self.b)).encode()
        self.manifest.write_bytes(self.raw)
        self.switch=self.root/app.SWITCH
        self.switch.write_bytes(app.ON)
        (self.root/"weather.json").write_bytes(b'{"ok":true}')
        self.viewer=app.Viewer(self.root,self.cache)
        self.sha="3"*40
        self.pin=(self.sha,app.local.blob_id(OLDER))
        self.checkout=self.enterContext(patch.object(app.local,"checkout",return_value=self.pin))
        self.body=self.enterContext(patch.object(app.fetch,"read_asset",return_value=VALID))
        self.clock=self.enterContext(patch.object(time,"time",return_value=app.stamp("2026-12-30T20:36:45Z")))
        self.images={VALID:"2026-12-30T20:32:00Z",OLDER:"2026-12-30T20:22:00Z"}
        self.enterContext(patch.dict("sys.modules",{"radar_scan":NS(scan_utc=self.images.get)}))

    def test_no_tracked_write_single_read(self):
        before=self.gif.stat()
        for path in ["/radar.gif?t=123","/radar%2egif","//radar.gif"]:
            status,headers,image=receive(self.viewer,path)
            self.assertEqual((status,image),(200,VALID))
            self.assertIn("Last-Modified: Wed, 30 Dec 2026 20:32:00 GMT",headers)
            self.assertIn("Cache-Control: no-store",headers)
        self.assertEqual(self.gif.read_bytes(),OLDER)
        self.assertEqual(before.st_mtime_ns,self.gif.stat().st_mtime_ns)
        self.body.assert_called_once()

    def test_non_radar_route(self):
        code,_,body=receive(self.viewer,"/weather.json")
        self.assertEqual((code,body),(200,b'{"ok":true}'))
        self.body.assert_not_called()
        self.checkout.assert_not_called()

    def test_head(self):
        code,headers,body=receive(self.viewer,method="HEAD")
        self.assertEqual((code,body),(200,b""))
        self.assertIn("Content-Length: "+str(len(VALID)),headers)

    def test_legacy_mode(self):
        self.switch.write_bytes(app.OFF)
        self.assertEqual(receive(self.viewer)[2],OLDER)
        self.body.assert_not_called()

    def test_known_previous(self):
        self.body.return_value=b"MISSING"
        self.assertEqual(receive(self.viewer)[2],OLDER)
        self.body.assert_called_once()

    def test_stale_images_503(self):
        self.clock.return_value=app.stamp("2026-12-30T20:47:01Z")
        self.assertEqual(receive(self.viewer)[0],503)
        self.assertEqual(self.gif.read_bytes(),OLDER)

    def test_transfer_time_never_renews_scan(self):
        self.images[VALID]="2026-12-30T19:55:00Z"
        self.clock.return_value=app.stamp("2026-12-30T20:40:00Z")
        self.assertEqual(receive(self.viewer)[0],503)

    def test_cooldown(self):
        self.body.return_value=b"HOLD 1999999999"
        self.assertEqual(receive(self.viewer)[2],OLDER)
        self.assertEqual(receive(self.viewer)[2],OLDER)
        self.assertEqual(receive(app.Viewer(self.root,self.cache))[2],OLDER)
        self.body.assert_called_once()

    def test_raw_unchanged_on_bad_download(self):
        self.body.return_value=VALID[:-1]
        self.assertEqual(receive(self.viewer)[2],OLDER)
        self.assertEqual(self.gif.read_bytes(),OLDER)

    def test_no_rollback(self):
        self.assertEqual(receive(self.viewer)[2],VALID)
        self.manifest.write_text(json.dumps(dict(schemaVersion=1,current=self.b,previous=None)))
        self.assertEqual(receive(self.viewer)[2],VALID)
        self.body.assert_called_once()

    def test_hint_changed_before_send(self):
        self.checkout.side_effect=[self.pin,("1"*40,self.pin[1])]
        self.assertEqual(receive(self.viewer)[0],503)

    def test_untrusted_file(self):
        self.gif.write_bytes(b"not radar")
        self.assertEqual(receive(self.viewer)[0],503)
        self.body.assert_not_called()

    def test_newest_git_fallback(self):
        self.manifest.write_text(json.dumps(dict(schemaVersion=1,current=self.a,previous=None)))
        self.images[OLDER]="2026-12-30T20:35:00Z"
        self.assertEqual(receive(self.viewer)[2],OLDER)

    def staging(self):
        self.enterContext(patch.object(app.tempfile,"gettempdir",return_value=str(self.home)))
        target=self.home/("kmem-backup-"+"a"*32)/"snapshot"
        target.mkdir(parents=True)
        with zipfile.ZipFile(target.parent/"snapshot.zip","w") as zipdata:
            zipdata.comment=self.sha.encode()
        for name in (app.local.MANIFEST,app.local.GIF,app.SWITCH):
            (target/name).write_bytes((self.root/name).read_bytes())
        return target

    def test_new_archive_only(self):
        dest=self.staging()
        app.stage(dest,self.root,self.sha)
        self.assertEqual((dest/app.local.GIF).read_bytes(),VALID)
        self.assertEqual(self.gif.read_bytes(),OLDER)
        self.assertEqual(receive(app.Viewer(dest,self.cache))[2],VALID)
        self.body.assert_called_once()

    def test_real_checkout_forbidden(self):
        with self.assertRaises(ValueError):
            app.stage(self.root,self.root,self.sha)
        self.assertEqual(self.gif.read_bytes(),OLDER)
        self.body.assert_not_called()

    def test_already_modified_staging_held(self):
        dest=self.staging()
        (dest/app.local.GIF).write_bytes(VALID)
        with self.assertRaises(ValueError):
            app.stage(dest,self.root,self.sha)
        self.body.assert_not_called()

    def test_archive_sha_mismatch(self):
        dest=self.staging()
        with self.assertRaises(ValueError):
            app.stage(dest,self.root,"1"*40)
        self.body.assert_not_called()

    def test_stale_archive_and_missing_asset(self):
        dest=self.staging()
        self.body.return_value=b"MISSING"
        self.clock.return_value=app.stamp("2026-12-30T20:42:00Z")
        with self.assertRaises(ValueError):
            app.stage(dest,self.root,self.sha)
        self.assertEqual((dest/app.local.GIF).read_bytes(),OLDER)


if __name__=="__main__":
    unittest.main()
