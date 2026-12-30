"""Regression for WX ALERT timing across consecutive prevailing TAF groups."""

from datetime import datetime, timezone
from unittest import TestCase, mock

import update_weather_local as updater


NOW = datetime(2026, 11, 25, 16, 38, tzinfo=timezone.utc)
METAR = "METAR KMEM 251554Z 01007KT 9SM -RA SCT070 OVC080 04/02 A3021"
ATIS = "MEM ATIS INFO M 1554Z. 01007KT 9SM -RA SCT070 OVC080 04/02 A3021."
TAF = (
    "TAF KMEM 251449Z 2515/2618 01009KT 6SM -RA SCT035 OVC050 "
    "FM251700 01010KT 4SM -RA BR OVC008 "
    "FM261100 33010KT 6SM BR OVC007 "
    "FM261500 31012G21KT P6SM OVC009"
)


class FrozenDatetime(datetime):
    @classmethod
    def now(cls, tz=None):
        return NOW.astimezone(tz) if tz else NOW.replace(tzinfo=None)


class TafAlertContinuityTests(TestCase):
    def summary(self, taf):
        with mock.patch.object(updater, "datetime", FrozenDatetime):
            return updater.summarize_weather_alerts(updater.detect_weather_alerts(METAR.replace("-RA ", ""), taf, ATIS.replace("-RA ", "")))

    def test_photo_case_continues_through_fm_with_a_ceiling_change(self):
        result = self.summary(TAF)
        self.assertEqual(result["wxAlertText"], "🌧️ -RA PSBL NOW-26 NOV 11Z")
        self.assertEqual(result["wxPrimaryAlert"]["tafStartIso"], "2026-11-25T15:00:00Z")
        self.assertEqual(result["wxPrimaryAlert"]["tafEndIso"], "2026-11-26T11:00:00Z")

    def test_does_not_join_across_a_dry_prevailing_group(self):
        taf = TAF.replace("FM251700 01010KT 4SM -RA BR OVC008",
                          "FM251700 01010KT P6SM OVC008 FM251900 01010KT 4SM -RA BR OVC008")
        self.assertEqual(self.summary(taf)["wxPrimaryAlert"]["tafWindow"], "NOW-17Z")

    def test_temporary_rain_does_not_extend_the_prevailing_window(self):
        taf = TAF.replace("FM251700 01010KT 4SM -RA BR OVC008",
                          "FM251700 01010KT P6SM OVC008 TEMPO 2517/2519 4SM -RA OVC008")
        self.assertEqual(self.summary(taf)["wxPrimaryAlert"]["tafWindow"], "NOW-17Z")


# Dec 30, 2026 weather.json at 810deeca0 (10:55Z) and 54f2f406a (11:45Z).
DEC_METAR = "METAR KMEM 301054Z 07004KT 10SM SCT250 02/M01 A3025 RMK AO2 SLP243 T00221006 $"
MIST = (
    "TAF KMEM 300901Z 3009/3112 VRB03KT P6SM FEW030 BKN250 \n"
    "  TEMPO 3010/3014 5SM BR FEW002 BKN200 \n"
    "  FM301400 10005KT P6SM BKN200 \n"
    "  FM310000 13004KT P6SM FEW250"
)
QUIET = (
    "TAF KMEM 301120Z 3012/3118 07004KT P6SM BKN250 \n"
    "  FM310000 14003KT P6SM FEW250 \n"
    "  FM311600 16007KT P6SM SKC"
)
CHECK = datetime(2026, 12, 30, 11, 55, 34, tzinfo=timezone.utc)


class KmemTafSupersessionTests(TestCase):
    def select(self, feed, cached="", now=CHECK):
        return updater.select_kmem_taf(now, (feed, None), (cached, None))

    def test_dec30_issue_supersedes_mist_on_cold_and_warm_loads(self):
        before = CHECK.replace(hour=10, second=47)
        self.assertEqual(self.select(QUIET, MIST, before), MIST)
        old_alerts = updater.detect_weather_alerts(DEC_METAR, MIST, now_z=before)
        self.assertEqual(updater.summarize_weather_alerts(old_alerts)["wxAlertText"], "🌫️ BR PSBL NOW-14Z")
        for clock in ("11:20:00", "11:45:47", "11:55:34", "12:00:00", "12:05:00"):
            now = datetime.fromisoformat(f"2026-12-30T{clock}+00:00")
            for cached in ("", MIST):
                with self.subTest(clock=clock, warm=bool(cached)):
                    selected = self.select(QUIET, cached, now)
                    self.assertEqual(selected, QUIET)
                    self.assertEqual(updater.detect_weather_alerts(DEC_METAR, selected, now_z=now), [])

    def test_issue_bridges_only_initial_prevailing_group(self):
        taf = QUIET.replace("P6SM BKN250", "5SM BR BKN250")
        alert, = updater.detect_weather_alerts(DEC_METAR, taf, now_z=CHECK)
        self.assertEqual((alert["sources"], alert["tafWindow"]), (["TAF"], "NOW-24Z"))
        for kind in ("TEMPO", "PROB30", "PROB40 TEMPO"):
            groups = updater.split_taf_groups_for_windows(
                QUIET.replace("FM310000", f"{kind} 3012/3014 5SM BR BKN200 FM310000"), CHECK
            )
            self.assertEqual((groups[1]["tafGroupType"], groups[1]["tafWindow"]), (kind, "12-14Z"))
            self.assertEqual(groups[2]["tafStartIso"], "2026-12-31T00:00:00Z")
            self.assertEqual(groups[-1]["tafEndIso"], "2026-12-31T18:00:00Z")

    def test_older_bad_or_failed_feed_cannot_reinstate_the_superseded_forecast(self):
        for feed in (MIST, "", "TAF unavailable", "TAF KMEM 301152Z 3012/3118 BROKEN"):
            self.assertEqual(self.select(feed, QUIET), QUIET)
        self.assertEqual(self.select(""), "")
        amd = QUIET.replace("TAF KMEM", "TAF AMD KMEM").replace("3012/", "3011/")
        cor = amd.replace("AMD", "COR")
        self.assertEqual(self.select(QUIET, amd), amd)
        self.assertEqual(self.select(cor, amd), cor)
        self.assertEqual(self.select(amd, cor), cor)
        self.assertEqual(self.select(QUIET.replace("1120Z", "1150Z"), cor), QUIET.replace("1120Z", "1150Z"))

    def test_cancellation_and_expiry_leave_no_hazard(self):
        for ending in ("3012/3118 CNL", "NIL", "3012/3118 NIL", "CNL"):
            withdrawn = "TAF AMD KMEM 301140Z " + ending
            self.assertEqual(self.select(withdrawn, MIST), withdrawn)
            self.assertEqual(self.select(MIST, withdrawn), withdrawn)
            self.assertEqual(updater.detect_weather_alerts(DEC_METAR, withdrawn, now_z=CHECK), [])
        taf = QUIET.replace("P6SM SKC", "5SM BR BKN200")
        before_end = CHECK.replace(day=31, hour=17)
        self.assertTrue(updater.detect_weather_alerts(DEC_METAR, taf, now_z=before_end))
        end = before_end.replace(hour=18, minute=0, second=0)
        self.assertEqual(updater.detect_weather_alerts(DEC_METAR, taf, now_z=end), [])

    def test_host_cache_handoff_cannot_restore_an_older_local_taf(self):
        local = {"allFeedsUpdatedZ": "2026-12-30 10:55Z", "taf": MIST}
        repo = {"allFeedsUpdatedZ": "2026-12-30 11:45Z", "taf": QUIET}
        with mock.patch.object(updater, "load_json_file", side_effect=[local, {}, repo]), \
             mock.patch.object(updater, "datetime", FrozenDatetime), mock.patch(__name__ + ".NOW", CHECK):
            self.assertEqual(updater.load_previous_weather()["taf"], QUIET)
