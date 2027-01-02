#!/usr/bin/env python3
"""Current observed WX must not be displaced by a more severe TAF hazard."""

from datetime import datetime, timezone
import unittest
from unittest import mock

import update_weather_local as updater


NOW = datetime(2026, 11, 3, 22, 48, tzinfo=timezone.utc)
METAR = "SPECI KMEM 032226Z 17011KT 5SM -RA SCT031 BKN055 OVC065 22/18 A2989 RMK AO2 RAB13"
ATIS = "MEM ATIS INFO J 2226Z SPECIAL. 17011KT 5SM -RA SCT031 BKN055 OVC065 22/18 A2989. ILS APCH IN USE RY 18C."
CLEAR = "METAR KMEM 032226Z 17011KT 10SM SCT031 BKN055 22/18 A2989"
TAF = (
    "TAF KMEM 032101Z 0321/0424 16014G24KT P6SM SCT025 OVC045 "
    "TEMPO 0321/0324 BKN025 "
    "FM040000 18012G22KT 5SM -SHRA VCTS SCT008 OVC015CB "
    "TEMPO 0400/0404 5SM -TSRA OVC015CB "
    "FM040400 20007KT P6SM VCSH BKN015 "
    "FM041000 24005KT P6SM BKN015 FM041700 27007KT P6SM BKN025"
)


class FrozenDatetime(datetime):
    @classmethod
    def now(cls, tz=None):
        return NOW.astimezone(tz) if tz else NOW.replace(tzinfo=None)


class CurrentFogMistTests(unittest.TestCase):
    """Keep distinct observed hazards and resolve just the conflicting field."""
    def select(self, m, a, *, metar_status="OK", atis_status="OK", **times):
        metar = "SPECI KMEM 021429Z 00000KT 1/2SM " + m + " OVC004 13/13 A3011"
        atis = "MEM ATIS INFO C 1454Z. 00000KT 3/4SM " + a + " VV003 14/14 A3012."
        now = datetime(2027, 1, 2, 15, 4, tzinfo=timezone.utc)
        meta = dict(metar_observed=now.replace(hour=14, minute=29), atis_observed=now.replace(hour=14, minute=54))
        meta.update(times)
        if meta["metar_observed"]:
            metar = metar.replace("021429Z", meta["metar_observed"].strftime("%d%H%MZ"))
        if meta["atis_observed"]:
            atis = atis.replace("1454Z", meta["atis_observed"].strftime("%H%MZ"))
        return updater.detect_weather_alerts(metar, "", atis, now_z=now,
            metar_fetch_status=metar_status, atis_fetch_status=atis_status, **meta)[0]

    def test_later_current_report_wins_in_either_direction(self):
        for old,new,expected in (("FG","BR","BR"), ("BR","FG","FG"), ("FZFG","BR","BR"), ("BR","FZFG","FZFG")):
            with self.subTest(old=old, new=new):
                a = self.select(old,new)
                self.assertEqual((a["code"], a["sources"]), (expected, ["ATIS"]))
                m = self.select(new,old, metar_observed=datetime(2027,1,2,15,2,tzinfo=timezone.utc))
                self.assertEqual((m["code"], m["sources"]), (expected, ["METAR"]))

    def test_equal_time_keeps_hazard_ranking_and_matching_sources(self):
        same = datetime(2027,1,2,14,54,tzinfo=timezone.utc)
        self.assertEqual(self.select("FG","BR",metar_observed=same)["text"], "FOG METAR")
        self.assertEqual(self.select("BR","FG",metar_observed=same)["text"], "FOG ATIS")
        self.assertEqual(self.select("BR","BR",metar_observed=same)["sources"], ["ATIS","METAR"])

    def test_different_times_but_matching_mist_keep_both_sources(self):
        # 5f740e2a, 27be68a8 and f92f8501 report mist on both feeds.
        for metar, atis in (("-DZ BR","-DZ BR"),("BR","-DZ BR")):
            alert = self.select(metar, atis)
            self.assertEqual((alert["code"],alert["sources"]), ("BR",["ATIS","METAR"]))

    def test_ambiguous_or_missing_weather_never_clears_fog(self):
        for missing in ("", "////", "NO MIST", "MISTAKE", "RMK BR", "NOTICE TO AIRMEN. BR", "BR ADVS YOU HAVE INFO Z"):
            with self.subTest(report=missing):
                self.assertEqual(self.select("FG", missing)["text"], "FOG METAR")
        self.assertEqual(self.select("FG","BR",atis_observed=None)["text"], "FOG METAR")
        future = datetime(2027,1,2,15,8,tzinfo=timezone.utc)
        self.assertEqual(self.select("FG","BR",atis_observed=future)["text"], "FOG METAR")

    def test_retained_or_degraded_candidate_cannot_displace_an_explicit_live_report(self):
        for status in ("USED_LAST_GOOD","WARN_SOURCE","STALE_SOURCE","FAILED_NO_LAST_GOOD"):
            with self.subTest(status=status):
                self.assertEqual(self.select("FG","BR",atis_status=status)["text"], "FOG METAR")
                self.assertEqual(self.select("FG","BR",metar_status=status)["text"], "BR ATIS")
                self.assertEqual(self.select("FG","",metar_status=status)["text"], "FOG METAR")

    def test_plain_reports_and_unrelated_hazards(self):
        self.assertEqual(self.select("FG","MIST")["text"],"BR ATIS")
        self.assertEqual(self.select("BR","FREEZING FOG")["code"],"FZFG")
        for code in ("TSRA","+RA","VA","SQ","LLWS"):
            with self.subTest(code=code):
                alert = self.select(code+" FG","BR")
                self.assertEqual((alert["code"],alert["sources"]),(code,["METAR"]))

    def test_drizzle_and_mist_survive_as_candidates_from_the_same_report(self):
        with mock.patch.object(updater,"select_current_alert",wraps=updater.select_current_alert) as rank:
            self.select("FG","-DZ BR")
        self.assertEqual({(a["code"],tuple(a["sources"])) for a in rank.call_args.args[0]},
                         {("-DZ",("ATIS",)), ("BR",("ATIS",))})


class CurrentWeatherPriorityTests(unittest.TestCase):
    def setUp(self):
        patcher = mock.patch.object(updater, "datetime", FrozenDatetime)
        patcher.start()
        self.addCleanup(patcher.stop)

    def test_mist_and_br_use_identical_code_text_and_effects(self):
        clear = "METAR KMEM 032226Z 17011KT 10SM SCT031 22/18 A2989"
        for observation in ("MIST", "BR"):
            atis = f"MEM ATIS INFO J 2226Z. 17011KT 5SM {observation} SCT031 22/18 A2989. ILS APCH IN USE RY 18C."
            alert = updater.detect_weather_alerts(clear, "", atis)[0]
            self.assertEqual(alert["code"], "BR")
            self.assertEqual(alert["text"], "BR ATIS")
            self.assertEqual((alert["displayTone"], alert["flash"], alert["pulse"]), ("blue", False, False))
        metar_br = clear.replace("10SM", "5SM BR")
        alert = updater.detect_weather_alerts(metar_br, "")[0]
        self.assertEqual(alert["text"], "BR METAR")
        # Neither source is absolute: a stronger current hazard wins.
        for metar, atis, source in (
            (metar_br, "MEM ATIS INFO J 2226Z. 5SM TSRA BKN030.", "ATIS"),
            (clear.replace("10SM", "5SM TSRA"), "MEM ATIS INFO J 2226Z. 5SM MIST BKN030.", "METAR"),
        ):
            alert = updater.detect_weather_alerts(metar, "", atis)[0]
            self.assertEqual(alert["code"], "TSRA")
            self.assertEqual(alert["sources"], [source])

    def test_reported_live_case_current_rain_beats_midnight_thunder(self):
        alerts = updater.detect_weather_alerts(METAR, TAF, ATIS)
        self.assertEqual(len(alerts), 1)
        self.assertEqual(alerts[0]["code"], "-RA")
        self.assertEqual(alerts[0]["sources"], ["ATIS", "METAR"])
        self.assertEqual(alerts[0]["text"], "-RA ATIS")
        summary = updater.summarize_weather_alerts(alerts)
        self.assertEqual(summary["wxAlertText"], "🌧️ -RA ATIS")
        self.assertEqual(summary["wxAlertTone"], "blue")
        self.assertFalse(summary["wxAlertFlash"])
        self.assertFalse(summary["wxAlertPulse"])
        self.assertIsNone(summary["wxSecondaryAlert"])

    def test_rain_in_either_report_hides_matching_forecast_until_both_clear(self):
        taf = "TAF KMEM 032101Z 0321/0424 17010KT P6SM SCT040 FM040000 18010KT 5SM -RA BKN015"
        clear_atis = ATIS.replace("-RA ", "")
        for metar, atis, expected in (
            (METAR, ATIS, "🌧️ -RA ATIS"),
            (CLEAR, ATIS, "🌧️ -RA ATIS"),
            (METAR, clear_atis, "🌧️ -RA METAR"),
            (CLEAR, clear_atis, "🌧️ -RA PSBL 04 NOV 00-24Z"),
        ):
            with self.subTest(expected=expected, metar=metar, atis=atis):
                summary = updater.summarize_weather_alerts(updater.detect_weather_alerts(metar, taf, atis))
                self.assertEqual(summary["wxAlertText"], expected)
                self.assertIsNone(summary["wxSecondaryAlert"])

    def test_current_source_is_not_relabeled_now_or_redated(self):
        # Retained reports remain METAR; freshness/observation time belongs to
        # the existing feed-age fields, not an invented NOW assertion.
        old_metar = METAR.replace("032226Z", "031226Z")
        summary = updater.summarize_weather_alerts(updater.detect_weather_alerts(old_metar, TAF))
        self.assertEqual(summary["wxPrimaryAlert"]["text"], "-RA METAR")
        self.assertNotIn("NOW", summary["wxPrimaryAlert"]["text"])
        self.assertIsNone(summary["wxSecondaryAlert"])

    def test_future_hazard_severity_cannot_override_current_rain(self):
        for code in ("VCTS", "-TSRA", "+TSRA", "FZRA", "VA", "FC"):
            with self.subTest(code=code):
                taf = (
                    "TAF KMEM 032101Z 0321/0424 17010KT P6SM SCT040 "
                    f"FM040000 18010KT 3SM {code} BKN015"
                )
                alert = updater.detect_weather_alerts(METAR, taf)[0]
                self.assertEqual(alert["code"], "-RA")
                self.assertEqual(alert["sources"], ["METAR"])
                self.assertEqual(alert["text"], "-RA METAR")

    def test_active_taf_window_is_still_forecast_not_observation(self):
        taf = "TAF KMEM 032101Z 0321/0424 17010KT 3SM +TSRA BKN015CB"
        alert = updater.detect_weather_alerts(METAR, taf, ATIS)[0]
        self.assertEqual(alert["code"], "-RA")
        self.assertEqual(alert["sources"], ["ATIS", "METAR"])

    def test_at_is_only_current_weather_still_wins(self):
        alert = updater.detect_weather_alerts(CLEAR, TAF, ATIS)[0]
        self.assertEqual(alert["text"], "-RA ATIS")
        self.assertEqual(alert["sources"], ["ATIS"])

    def test_more_restrictive_metar_is_not_hidden_by_atis(self):
        for code in ("TSRA", "FZRA", "+RA"):
            with self.subTest(code=code):
                alert = updater.detect_weather_alerts(METAR.replace("-RA", code), TAF, ATIS)[0]
                self.assertEqual(alert["code"], code)
                self.assertEqual(alert["sources"], ["METAR"])
                self.assertEqual(alert["text"], f"{code} METAR")

    def test_current_rain_intensity_precedes_source_preference(self):
        for metar_code, atis_code, expected_code, expected_source in (
            ("RA", "-RA", "RA", "METAR"),
            ("-RA", "RA", "RA", "ATIS"),
            ("RA", "+RA", "+RA", "ATIS"),
            ("+RA", "RA", "+RA", "METAR"),
        ):
            with self.subTest(metar=metar_code, atis=atis_code):
                alerts = updater.detect_weather_alerts(METAR.replace("-RA", metar_code), TAF, ATIS.replace("-RA", atis_code))
                self.assertEqual(alerts[0]["code"], expected_code)
                self.assertEqual(alerts[0]["sources"], [expected_source])
                self.assertEqual(alerts[0]["text"], f"{expected_code} {expected_source}")
                self.assertEqual(len(alerts), 1)

    def test_current_thunder_keeps_red_flash(self):
        alert = updater.detect_weather_alerts(METAR.replace("-RA", "TSRA"), TAF, ATIS)[0]
        self.assertEqual(alert["displayTone"], "red")
        self.assertTrue(alert["flash"])

    def test_existing_color_and_motion_scheme_is_unchanged(self):
        for code, category, observed, possible in (
            ("-RA", "rain", ("blue", False, False), ("blue", False, False)),
            ("RA", "rain", ("blue", False, False), ("blue", False, False)),
            ("BR", "mist", ("blue", False, False), ("blue", False, False)),
            ("+RA", "rain", ("yellow", False, True), ("yellow", False, True)),
            ("SN", "snow", ("yellow", False, True), ("yellow", False, True)),
            ("FG", "fog", ("yellow", False, True), ("yellow", False, True)),
            ("TSRA", "thunder", ("red", True, False), ("yellow", False, True)),
            ("VCTS", "thunder", ("red", True, False), ("yellow", False, True)),
            ("FZRA", "freezing", ("red", True, False), ("yellow", False, True)),
            ("FZFG", "fog", ("red", True, False), ("yellow", False, True)),
            ("LLWS", "wind_shear", ("red", True, False), ("yellow", False, True)),
            ("VA", "ash", ("red", True, False), ("yellow", False, True)),
        ):
            for source, expected in (("ATIS", observed), ("METAR", observed), ("TAF", possible)):
                with self.subTest(code=code, source=source):
                    result = updater.classify_alert(code, [source], category)
                    self.assertEqual(result[1:4], expected)

    def test_when_current_weather_clears_forecast_returns_unchanged(self):
        alert = updater.detect_weather_alerts(CLEAR, TAF)[0]
        self.assertEqual(alert["code"], "-TSRA")
        self.assertEqual(alert["sources"], ["TAF"])
        self.assertEqual(alert["text"], "-TSRA PSBL 04 NOV 00-04Z")
        self.assertEqual(alert["displayTone"], "yellow")
        self.assertTrue(alert["pulse"])

    def test_expired_forecast_is_not_resurrected_after_current_clears(self):
        expired = "TAF KMEM 031700Z 0318/0322 17010KT 3SM TSRA BKN015CB"
        self.assertEqual(updater.detect_weather_alerts(CLEAR, expired), [])

    def test_missing_forecast_does_not_hide_current_weather(self):
        self.assertEqual(updater.detect_weather_alerts(METAR, "", ATIS)[0]["text"], "-RA ATIS")


if __name__ == "__main__":
    unittest.main()
