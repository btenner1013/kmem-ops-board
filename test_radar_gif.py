"""Offline KNQA delivery checks. Construct fixtures so a bad live GIF cannot mask failure."""

import io
import os
import tempfile
import unittest
from pathlib import Path
from struct import pack
from unittest.mock import patch

import kmem_updater as coordinator
import test_metar_commit_record as publication
import update_weather_local as weather
from radar_gif import MAX_BYTES, validate_radar_gif


def frame(pixels, color, delay, last_code=257):
    # Flat color encoded in repeated 1..200-pixel runs, clearing before
    # dictionary growth would require 10-bit codes.
    codes = []
    remaining = pixels
    while remaining:
        codes.extend((256, color))
        remaining -= 1
        for run in range(2, 201):
            if remaining < run:
                break
            codes.append(256 + run)
            remaining -= run
    codes.append(last_code)
    stream = sum(code << (9 * i) for i, code in enumerate(codes)).to_bytes((9 * len(codes) + 7) // 8, "little")
    blocks = [stream[i:i + 255] for i in range(0, len(stream), 255)]
    w, h = (1, 1) if pixels == 1 else (600, 550)
    return (pack("<BBBBHBB", 33, 249, 4, 4, delay, 0, 0) + pack("<BHHHHBB", 44, 0, 0, w, h, 0, 8)
            + b"".join(bytes([len(b)]) + b for b in blocks) + b"\0")


HEADER = (b"GIF89a" + pack("<HHBBB", 600, 550, 128, 0, 0) + b"\0\0\0\xff\xff\xff"
          + b"!\xff\x0bNETSCAPE2.0\x03\x01\0\0\0")
FIRST = frame(330000, 0, 20)
PREFIX = HEADER + FIRST + b"".join(frame(1, i % 2, 20) for i in range(1, 9))
VALID = PREFIX + frame(1, 1, 150) + b";"
OLDER = VALID.replace(b"\xff\xff\xff", b"\xff\xee\xdd", 1)


class RadarPublicationTests(unittest.TestCase):
    def setUp(self):
        self.path = Path(self.enterContext(tempfile.TemporaryDirectory())) / "radar.gif"
        self.enterContext(patch.object(weather, "RADAR_GIF_PATH", self.path))
        self.request = self.enterContext(patch.object(weather.urllib.request, "urlopen"))
        self.enterContext(patch.dict(os.environ, {"KMEM_SKIP_RADAR": "0"}))

    def cycle(self, body, status=200, size=None):
        self.request.reset_mock()
        response = io.BytesIO(body)
        response.status = status
        response.headers = {} if size is None else {"Content-Length": str(size)}
        self.request.return_value = response
        with patch.object(weather, "build_weather_json") as build, \
                patch.object(weather, "maintain_taf_current_safely") as taf:
            weather.generate_once()
        build.assert_called_once()
        taf.assert_called_once()
        self.request.assert_called_once()
        self.assertEqual(self.request.call_args.args[0].full_url, weather.RADAR_GIF_URL)
        self.assertEqual(self.request.call_args.kwargs, {"timeout": 20})

    def retain(self):
        self.path.write_bytes(OLDER)
        os.utime(self.path, (1600000000, 1600000000))
        self.stamp = self.path.stat().st_mtime_ns

    def assert_retained(self):
        self.assertEqual(self.path.read_bytes(), OLDER)
        self.assertEqual(self.path.stat().st_mtime_ns, self.stamp)
        self.assertEqual(list(self.path.parent.iterdir()), [self.path])

    def test_valid_and_repeated_loop(self):
        validate_radar_gif(HEADER + FIRST + frame(1, 1, 200) + b";")
        self.cycle(OLDER)
        self.assertEqual(self.path.read_bytes(), OLDER)
        self.retain()
        self.cycle(OLDER)
        self.assert_retained()
        self.cycle(VALID, size=len(VALID))
        self.assertEqual(self.path.read_bytes(), VALID)

    def test_invalid_or_missing_keeps_original_age_and_recovers(self):
        self.retain()
        for bad in (b"", b"<html>" + b"x" * 1100, VALID[:1500], VALID[:-1], VALID + b"junk",
                    VALID[:6] + b"\xff\xff" + VALID[8:], HEADER + FIRST + b";",
                    PREFIX + frame(1, 1, 0) + b";", HEADER + FIRST + frame(1, 1, 20) * 64 + b";",
                    b"x" * (MAX_BYTES + 1)):
            with self.subTest(size=len(bad)):
                self.cycle(bad)
                self.assert_retained()
        self.cycle(VALID)
        self.assertEqual(self.path.read_bytes(), VALID)

    def test_last_frame_corruption_with_valid_block_sizes_and_trailer(self):
        self.retain()
        for frame_data in (frame(1, 1, 150, last_code=400), frame(1, 2, 150), frame(1, 1, 150, last_code=0)):
            self.cycle(PREFIX + frame_data + b";")
            self.assert_retained()

    def test_wrong_pixel_count_and_missing_control(self):
        for bad in (VALID.replace(FIRST, frame(329999, 0, 20)), VALID.replace(FIRST, frame(330001, 0, 20)),
                    VALID.replace(FIRST, FIRST[8:]), VALID.replace(b"NETSCAPE2.0", b"OTHERFORMAT")):
            with self.assertRaises(ValueError):
                validate_radar_gif(bad)

    def test_cold_start_invalid_body_does_not_create_false_loop(self):
        self.cycle(VALID[:-2])
        self.assertFalse(self.path.exists())

    def test_http_and_io_failure_leave_weather_and_prior_image_intact(self):
        self.retain()
        for status in (206, 404, 429, 500):
            self.cycle(VALID, status)
            self.assert_retained()
        self.cycle(VALID, size=len(VALID) + 1)
        self.assert_retained()
        with patch.object(weather.os, "replace", side_effect=OSError("locked")):
            self.cycle(VALID)
            self.assert_retained()
        self.request.side_effect = TimeoutError()
        self.cycle(b"")
        self.assert_retained()

    def test_remote_move_regeneration_keeps_newer_remote_without_another_request(self):
        for role in ("PRIMARY", "BACKUP"):
            with patch.object(coordinator, "_log_generator_output") as output:
                publication.MockPublicationTests().run_simulation(["", ""], role=role)
            flags = [call.args[1]["KMEM_SKIP_RADAR"] for call in output.call_args_list]
            self.assertEqual(flags, ["0", "1"])
        self.retain()
        with patch.dict(os.environ, {"KMEM_SKIP_RADAR": "1"}), \
                patch.object(weather, "build_weather_json") as build, \
                patch.object(weather, "maintain_taf_current_safely") as taf:
            weather.generate_once()
        build.assert_called_once()
        taf.assert_called_once()
        self.request.assert_not_called()
        self.assert_retained()
