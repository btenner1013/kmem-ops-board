#!/usr/bin/env python3
"""Regression tests for KMEM D-ATIS selection and active-runway parsing."""

import json
import unittest
from contextlib import ExitStack
from datetime import datetime, timezone
from io import BytesIO
from pathlib import Path
from unittest import mock

import kmem_updater
import update_weather_local as u


FULL_ZULU_ATIS = (
    "MEM ATIS INFO Z 0854Z. 07004KT 10SM SCT250 28/23 A2997 "
    "(TWO NINER NINER SEVEN). VISUAL APCH IN USE RY 27. "
    "SIMUL DEPS IN USE RY 18R 18C 18L, DEPG RWYS 27. NOTICE TO AIRMEN. "
    "RY 27 ALS OTS. RWY 18R RAILS OTS. RWY 27 RAILS OTS. "
    "BIRD ACTIVITY RPTD IN THE VC OF THE ARPT. "
    "HAZD WX INFO FOR MEM AREA AVBL FM FSS. "
    "READBACK ALL RWY HOLD SHORT INSTRUCTIONS. "
    "CONSOLIDATED WAKE TURBULENCE STANDARDS IN EFFECT. 222' CRANE IS DOWN. "
    "UNAUTH LASER ILLUMINATION EVENT. AT 0915Z, 5 MI SW, 035 FEET GREEN LASER, "
    "FROM THE 5 MI SW. AT GATES 18, 20, 22, 23, 40 CTC GC FOR PUSHBACK. "
    "ADVS YOU HAVE INFO Z."
)

INCIDENT_DELTA_ATIS = (
    "MEM ATIS INFO D 1054Z. 20008KT 10SM CLR 27/20 A3002 "
    "(THREE ZERO ZERO TWO) RMK AO2 SLP162 T02670200. "
    "SIMUL VISUAL APCHS IN USE RY 18L, 18R, 27. "
    "SIMUL DEPS IN USE RY 18R 18C 18L. 18L. NOTICE TO AIRMEN. "
    "ILS RWY 27 OTS, RY 18R REILS OTS, RY 36C PAPI OTS, FREQ 119.7 OTS. "
    "BIRD ACTIVITY RPTD IN THE VC OF THE ARPT. "
    "HAZD WX INFO FOR MEM AREA AVBL FM FSS. "
    "READBACK ALL RWY HOLD SHORT INSTRUCTIONS. "
    "CONSOLIDATED WAKE TURBULENCE STANDARDS IN EFFECT. 222' CRANE IS DOWN. "
    "AT GATES 18, 20, 22, 23, 40 CTC GC FOR PUSHBACK. "
    "ADVS YOU HAVE INFO D."
)

INCIDENT_PAPA_ATIS = (
    "MEM ATIS INFO P 1054Z. 24003KT 10SM FEW047 FEW200 00/M01 A2997. "
    "ILS APCH IN USE RY 36L. DEPG RWYS 36L. ADVS YOU HAVE INFO P."
)
INCIDENT_0954_METAR = "METAR KMEM 150954Z 29004KT 10SM FEW015 BKN200 01/M01 A2996 RMK AO2"

# 869b7f6, still served at 15:04Z. The 14:54Z METAR did not arrive until f8754b3.
MIKE_SPECI = "SPECI KMEM 221429Z 17012G19KT 10SM BKN027 OVC036 13/09 A2993 RMK AO2 T01280089 $"
MIKE_ATIS = (
    "MEM ATIS INFO M 1454Z. 17010KT 10SM BKN029 OVC034 13/09 A2993 (TWO NINER NINER THREE) "
    "RMK AO2 SLP134 T01330089 53001. ILS APCH IN USE RY 18L, 18R. "
    "SIMUL DEPS IN USE RY 18R 18C 18L. ADVS YOU HAVE INFO M"
)


def atis(letter, time_z, runway="27"):
    return (
        f"MEM ATIS INFO {letter} {time_z}. 09005KT 10SM SCT250 25/20 A3000. "
        f"VISUAL APCH IN USE RY {runway}. DEPG RWYS {runway}. "
        f"ADVS YOU HAVE INFO {letter}."
    )


class CurrentWindSelectionTests(unittest.TestCase):
    older = datetime(2026, 12, 16, 1, 54, tzinfo=timezone.utc)
    current = datetime(2026, 12, 16, 2, 54, tzinfo=timezone.utc)
    old_metar = "METAR KMEM 160154Z 19004KT 10SM CLR 01/M04 A3007 RMK AO2"
    calm_metar = "METAR KMEM 160254Z 00000KT 10SM CLR 00/M04 A3008 RMK AO2"
    calm_atis = "MEM ATIS INFO M 0254Z. 00000KT 10SM CLR 00/M04 A3008. ADVS YOU HAVE INFO M."

    def test_mike_replaces_the_entire_older_gusty_speci_while_both_are_healthy(self):
        observed = datetime(2026, 12, 22, 14, 54, tzinfo=timezone.utc)
        result = u.parse_best_observation_values(
            MIKE_SPECI, MIKE_ATIS, "OK", metar_fetch_status="OK",
            metar_observed=observed.replace(minute=29), atis_observed=observed,
        )
        self.assertEqual(result["obsFieldSources"]["wind"], "ATIS")
        self.assertEqual(result["windData"], u.parse_wind("17010KT"))
        self.assertIsNone(result["windData"]["windGustKt"])
        self.assertEqual(result["ceilingFt"], 2900)

    def test_latest_complete_wind_wins_across_utc_midnight_in_either_direction(self):
        older = datetime(2026, 12, 31, 23, 54, tzinfo=timezone.utc)
        newer = datetime(2027, 1, 1, 0, 4, tzinfo=timezone.utc)
        for token in ("00000KT", "VRB03KT", "26005KT", "26005G12KT"):
            for source in ("ATIS", "METAR"):
                with self.subTest(source=source, token=token):
                    atis_new = source == "ATIS"
                    metar = "SPECI KMEM " + ("312354Z 17012G29KT" if atis_new else "010004Z " + token) + " 10SM CLR"
                    message = atis("B", "0004Z" if atis_new else "2354Z").replace(
                        "09005KT", token if atis_new else "17012G29KT")
                    result = u.parse_best_observation_values(
                        metar, message, "OK", metar_observed=older if atis_new else newer,
                        atis_observed=newer if atis_new else older,
                    )
                    self.assertEqual(result["obsFieldSources"]["wind"], source)
                    self.assertEqual(result["windData"], u.parse_wind(token))

    def test_newer_report_without_complete_surface_wind_does_not_clear_valid_gust(self):
        for missing in ("/////KT", "41006KT", "10SM RMK WIND 27033G42KT",
                        "TEMPO 23030G45KT", "WS020/24048KT", "RWY 18 WIND 280 AT 28"):
            with self.subTest(missing=missing):
                result = u.parse_best_observation_values(
                    self.old_metar.replace("19004KT", "17012G19KT"), self.calm_atis.replace("00000KT", missing),
                    "OK", metar_observed=self.older, atis_observed=self.current,
                )
                self.assertEqual(result["obsFieldSources"]["wind"], "METAR")
                self.assertEqual(result["windData"]["windGustKt"], 19)

    def test_newer_spoken_atis_keeps_its_own_gust_and_direction(self):
        result = u.parse_best_observation_values(
            self.old_metar, self.calm_atis.replace("00000KT", "WIND 210 AT 8 GUSTING TO 18"),
            "OK", metar_observed=self.older, atis_observed=self.current,
        )
        self.assertEqual(result["windData"], u.parse_wind("21008G18KT"))

    def test_wind_trend_reference_never_combines_speed_and_gust_from_different_reports(self):
        reference = {"windSpeedKt": 8, "windGustKt": None}
        previous = {"windSpeedKt": 12, "windGustKt": 19}
        self.assertEqual(u.reference_wind(reference, previous), (8, None))
        self.assertEqual(u.reference_wind({"windGustKt": 22}, previous), (12, 19))
        self.assertEqual(u.reference_wind(None, previous), (12, 19))
        self.assertEqual(u.reference_wind({"windSpeedKt": 0}, previous), (0, None))
        self.assertEqual(u.reference_wind(None, {}), (None, None))

    def test_current_atis_calm_wins_over_older_degraded_metar(self):
        for status in ("WARN_SOURCE", "USED_LAST_GOOD", "STALE_SOURCE", "STALE_LAST_GOOD"):
            for calm in ("00000KT", "WIND CALM"):
                with self.subTest(status=status, calm=calm):
                    selected = u.parse_best_observation_values(
                        self.old_metar, self.calm_atis.replace("00000KT", calm), "OK", metar_fetch_status=status,
                        metar_observed=self.older, atis_observed=self.current,
                    )
                    self.assertEqual(selected["obsFieldSources"]["wind"], "ATIS")
                    self.assertEqual(selected["windData"]["windRaw"], "00000KT")
                    self.assertEqual(selected["windData"]["windDisplay"], "CALM")
                    self.assertEqual(selected["windData"]["windSpeedKt"], 0)

    def test_current_metar_calm_wins_over_older_retained_atis_wind(self):
        selected = u.parse_best_observation_values(
            self.calm_metar, atis("L", "0154Z").replace("09005KT", "19004KT"), "USED_LAST_GOOD",
            metar_observed=self.current, atis_observed=self.older,
        )
        self.assertEqual(selected["obsFieldSources"]["wind"], "METAR")
        self.assertEqual(selected["windData"]["windDisplay"], "CALM")
        self.assertEqual(selected["windData"]["windSpeedKt"], 0)

    def test_retained_atis_cannot_take_the_wind_from_a_live_metar(self):
        result = u.parse_best_observation_values(
            self.old_metar.replace("160154Z", "160229Z"), self.calm_atis.replace("00000KT", "18015G26KT"),
            "USED_LAST_GOOD", metar_observed=self.current.replace(minute=29), atis_observed=self.current,
        )
        self.assertEqual(result["obsFieldSources"]["wind"], "METAR")
        self.assertEqual(result["windData"]["windRaw"], "19004KT")

    def test_equal_time_winds_keep_peak_and_speed_thresholds(self):
        for metar, expected in (("17013G15KT", "ATIS"), ("17014KT", "METAR"), ("17010G16KT", "METAR")):
            with self.subTest(metar=metar):
                result = u.parse_best_observation_values(
                    self.calm_metar.replace("00000KT", metar), self.calm_atis.replace("00000KT", "17010KT"), "OK",
                    metar_observed=self.current, atis_observed=self.current,
                )
                self.assertEqual(result["obsFieldSources"]["wind"], expected)

    def test_matching_current_calm_reports_use_the_atis_tie_breaker(self):
        selected = u.parse_best_observation_values(
            self.calm_metar, self.calm_atis, "OK", metar_observed=self.current, atis_observed=self.current,
        )
        self.assertEqual(selected["obsFieldSources"]["wind"], "ATIS")
        self.assertEqual(selected["windData"]["windSpeedKt"], 0)

    def test_keep_restrictive_comparison_when_moving_wind_is_current_or_as_new(self):
        for status in ("OK", "USED_LAST_GOOD"):
            with self.subTest(status=status):
                selected = u.parse_best_observation_values(
                    self.old_metar.replace("160154Z 19004KT", "160254Z 19004G14KT"), self.calm_atis, "OK",
                    metar_fetch_status=status, metar_observed=self.current, atis_observed=self.current,
                )
                self.assertEqual(selected["obsFieldSources"]["wind"], "METAR")
                self.assertEqual(selected["windData"]["windGustKt"], 14)

    def test_keep_moving_wind_fallback_when_current_atis_has_no_wind(self):
        selected = u.parse_best_observation_values(
            self.old_metar, self.calm_atis.replace("00000KT ", ""), "OK", metar_fetch_status="WARN_SOURCE",
            metar_observed=self.older, atis_observed=self.current,
        )
        self.assertEqual(selected["obsFieldSources"]["wind"], "METAR")
        self.assertEqual(selected["windData"]["windDisplay"], "19004KT")


class CurrentVisibilitySelectionTests(unittest.TestCase):
    older = datetime(2026, 12, 18, 1, 54, tzinfo=timezone.utc)
    current = datetime(2026, 12, 18, 2, 54, tzinfo=timezone.utc)
    metar = "METAR KMEM 180154Z 00000KT 8SM CLR 04/00 A3024 RMK AO2 SLP240 T00440000 $"
    whiskey = (
        "MEM ATIS INFO W 0254Z. 00000KT 10SM CLR 03/00 A3023 (THREE ZERO TWO THREE). "
        "SIMUL VISUAL APCHS IN USE RY 36L, 36R, 27. DEPG RWYS 36C. ADVS YOU HAVE INFO W."
    )

    def select(self, metar, atis_text, atis_status="OK", *, metar_status="OK", reverse=False):
        return u.parse_best_observation_values(
            metar, atis_text, atis_status, metar_fetch_status=metar_status,
            metar_observed=self.current if reverse else self.older,
            atis_observed=self.older if reverse else self.current,
        )

    def check_visibility(self, selected, source, value, display):
        self.assertEqual(selected["obsFieldSources"]["visibility"], source)
        self.assertEqual(selected["visibilitySm"], value)
        self.assertEqual(selected["visibilityDisplay"], display)

    def test_whiskey_visibility_wins_when_metar_is_degraded(self):
        healthy = self.select(self.metar, self.whiskey)
        self.check_visibility(healthy, "METAR", 8, "8 SM")
        for status in ("WARN_SOURCE", "USED_LAST_GOOD", "WARN_LAST_GOOD", "STALE_SOURCE", "STALE_LAST_GOOD"):
            with self.subTest(status=status):
                selected = self.select(self.metar, self.whiskey, metar_status=status)
                self.check_visibility(selected, "ATIS", 10, "10 SM")
                self.assertEqual(selected["metarVisibilitySm"], 8)
                self.assertEqual(selected["windData"], healthy["windData"])
                for key in ("altimeter", "ceilingFt", "tempC", "dewpointC"):
                    self.assertEqual(selected[key], healthy[key])

    def test_current_metar_wins_over_retained_or_degraded_atis(self):
        obscured = self.whiskey.replace("0254Z", "0154Z").replace("10SM", "M1/4SM")
        for status in ("USED_LAST_GOOD", "WARN_SOURCE", "WARN_LAST_GOOD", "STALE_SOURCE", "STALE_LAST_GOOD"):
            with self.subTest(status=status):
                selected = self.select(self.metar.replace("180154Z", "180254Z"), obscured, status, reverse=True)
                self.check_visibility(selected, "METAR", 8, "8 SM")

    def test_atis_fraction_wins_the_effective_tie_and_tower_visibility_is_excluded(self):
        report = self.whiskey.replace("10SM", "TOWER VISIBILITY IS 1/4SM. VISIBILITY 1 1/2SM.")
        selected = self.select(self.metar.replace("8SM", "1 1/2SM"), report)
        self.check_visibility(selected, "ATIS", 1.5, "1 1/2 SM")

    def test_both_degraded_choose_the_latest_valid_observation(self):
        selected = self.select(self.metar, self.whiskey, "WARN_LAST_GOOD", metar_status="STALE_SOURCE")
        self.check_visibility(selected, "ATIS", 10, "10 SM")
        older_atis = self.whiskey.replace("0254Z", "0154Z").replace("10SM", "1SM")
        newer_metar = self.metar.replace("180154Z", "180254Z")
        selected = self.select(newer_metar, older_atis, "STALE_SOURCE", metar_status="WARN_LAST_GOOD", reverse=True)
        self.check_visibility(selected, "METAR", 8, "8 SM")

    def test_missing_or_invalid_current_value_uses_parsed_fallback_only(self):
        for report in (self.whiskey.replace("10SM ", ""), self.whiskey.replace("10SM", "VISIBILITY 1/0SM")):
            with self.subTest(report=report):
                selected = self.select(self.metar, report, metar_status="WARN_SOURCE")
                self.check_visibility(selected, "METAR", 8, "8 SM")
        with_remarks_only = self.metar.replace("8SM ", "").replace("RMK ", "RMK TWR VIS 1SM ")
        selected = self.select(with_remarks_only, self.whiskey, "STALE_SOURCE")
        self.check_visibility(selected, "ATIS", 10, "10 SM")

    def test_invalid_unavailable_or_unstamped_fallback_leaves_visibility_unknown(self):
        selected = self.select(self.metar.replace("8SM", "1/0SM"), "D-ATIS unavailable", "FAILED_NO_LAST_GOOD",
                               metar_status="WARN_SOURCE")
        self.check_visibility(selected, "NONE", None, "--")
        selected = u.parse_best_observation_values(
            self.metar, self.whiskey, "LAST_GOOD_TIME_UNKNOWN", metar_fetch_status="STALE_SOURCE",
        )
        self.check_visibility(selected, "NONE", None, "--")

    def test_newer_retained_visibility_supersedes_only_an_older_degraded_reading(self):
        record = {"value": 10, "display": "10 SM", "source": "ATIS", "observedZ": "2026-12-18T02:54:00Z"}
        no_current_visibility = self.whiskey.replace("10SM ", "")
        for status, source, value, display in (("WARN_SOURCE", "NONE", None, "--"), ("OK", "METAR", 8, "8 SM")):
            with self.subTest(status=status):
                selected = u.parse_best_observation_values(
                    self.metar, no_current_visibility, "OK", metar_fetch_status=status, metar_observed=self.older,
                    atis_observed=self.current, retained_visibility=record,
                )
                self.check_visibility(selected, source, value, display)

    def test_cached_visibility_requires_matching_report_and_display(self):
        now = datetime(2026, 12, 18, 3, 4, tzinfo=timezone.utc)
        prior = {
            "obsFieldSources": {"visibility": "METAR"}, "metarFetchStatus": "WARN_SOURCE",
            "metar": self.metar.replace("8SM", "1 1/2SM"), "metarObservedZ": "2026-12-18T01:54:00Z",
            "visibilitySm": 1.5, "visibilityDisplay": "1 1/2 SM",
        }
        retained = u.previous_visibility_record(prior, now)
        self.assertEqual(retained, {"value": 1.5, "display": "1 1/2 SM", "source": "METAR",
                                    "observedZ": "2026-12-18T01:54:00Z"})
        self.assertIsNone(u.previous_visibility_record({**prior, "metarObservedZ": "2026-12-18T02:54:00Z"}, now))
        self.assertIsNone(u.previous_visibility_record({"visibilityLastKnown": {**retained, "display": "6 SM"}}, now))
        self.assertEqual(u.previous_visibility_record({"visibilityLastKnown": retained}, now), retained)


class CeilingSelectionTests(unittest.TestCase):
    older = datetime(2027, 1, 1, 7, 54, tzinfo=timezone.utc)
    current = datetime(2027, 1, 1, 8, 54, tzinfo=timezone.utc)

    def check_sky(self, metar, atis, expected, *, mtime=older, atime=current, mstatus="OK", astatus="OK"):
        mstamp = (mtime or self.older).strftime("%d%H%MZ")
        astamp = (atime or self.current).strftime("%H%MZ")
        result = u.parse_best_observation_values(
            f"METAR KMEM {mstamp} 18004KT 10SM {metar} 08/M02 A3016 RMK AO2 OVC001",
            f"MEM ATIS INFO K {astamp}. 18004KT 10SM {atis} 08/M02 A3016. RMK BKN001. ADVS YOU HAVE INFO K.",
            astatus, metar_fetch_status=mstatus, metar_observed=mtime, atis_observed=atime,
        )
        self.assertEqual((result["obsFieldSources"]["ceiling"], result["ceilingFt"], result["ceilingDisplay"]), expected)

    def test_complete_sky_wins_by_observation_across_midnight_in_both_directions(self):
        old = datetime(2026, 12, 31, 23, 54, tzinfo=timezone.utc)
        new = datetime(2027, 1, 1, 0, 4, tzinfo=timezone.utc)
        for sky, feet in (("FEW050 BKN250", 25000), ("BKN015CB OVC025", 1500), ("VV000", 0), ("SCT250", None)):
            label = "UNL" if feet is None else f"{feet} FT"
            with self.subTest(sky=sky):
                self.check_sky("OVC045", sky, ("ATIS", feet, label), mtime=old, atime=new)
                self.check_sky(sky, "OVC045", ("METAR", feet, label), mtime=new, atime=old)

    def test_simultaneous_conflict_uses_lower_even_within_500_ft(self):
        for other in ("BKN011", "FEW050", "CLR"):
            self.check_sky("OVC009", other, ("METAR", 900, "900 FT"), mtime=self.current)
            self.check_sky(other, "OVC009", ("ATIS", 900, "900 FT"), mtime=self.current)
        self.check_sky("BKN250", "FEW050 BKN250", ("ATIS", 25000, "25000 FT"), mtime=self.current)

    def test_inconclusive_sky_does_not_replace_an_earlier_valid_layer_or_mean_unlimited(self):
        for sky in ("", "FEW050 VV///", "BKN/// OVC250", "SCT/// BKN250", "CLR OVC250",
                    "BKN250///", "TEMPO BKN005", "RMK BKN005"):
            with self.subTest(sky=sky):
                self.check_sky("OVC045", sky, ("METAR", 4500, "4500 FT"), mstatus="WARN_SOURCE")
                self.check_sky(sky, "OVC045", ("ATIS", 4500, "4500 FT"), mtime=self.current, atime=self.older)
                self.check_sky(sky, sky, ("NONE", None, "--"))

    def test_freshness_and_undated_inputs_do_not_restore_old_authority(self):
        for status in ("WARN_SOURCE", "STALE_SOURCE", "FAILED_NO_LAST_GOOD", "SOURCE_TIME_UNKNOWN"):
            self.check_sky("OVC045", "BKN002", ("METAR", 4500, "4500 FT"), astatus=status)
        self.check_sky("OVC045", "BKN002", ("METAR", 4500, "4500 FT"), atime=None)
        self.check_sky("OVC002", "BKN250", ("ATIS", 25000, "25000 FT"), mtime=None)
        self.check_sky("OVC002", "BKN250", ("ATIS", 25000, "25000 FT"), mstatus="STALE_LAST_GOOD")
        self.check_sky("OVC002", "", ("NONE", None, "--"), mstatus="FAILED_NO_LAST_GOOD")

    def test_recovery_uses_latest_metar_row_in_either_input_order(self):
        old = "METAR KMEM 010754Z 17004KT 10SM OVC045 08/M03 A3017"
        new = "METAR KMEM 010854Z 18004KT 10SM FEW050 BKN250 08/M02 A3016"
        for rows in ((old, new), (new, old)):
            selected = u.choose_latest_metar_report("\n".join(rows), self.current)
            self.assertEqual(selected, new)
            result = u.parse_best_observation_values(
                selected, "", "FAILED_NO_LAST_GOOD", metar_observed=self.current,
            )
            self.assertEqual((result["obsFieldSources"]["ceiling"], result["ceilingFt"]), ("METAR", 25000))


class AtisOperationsTests(unittest.TestCase):
    def setUp(self):
        self.now = datetime(2026, 8, 21, 10, 18, tzinfo=timezone.utc)

    def test_separator_slash_metar_wind_remains_available_when_atis_is_unavailable(self):
        metar = "METAR KMEM 131054Z 180/04KT 10SM R36L/P6000FT OVC250 24/22 A2999 RMK AO2"
        parsed = u.parse_wind(metar)
        self.assertEqual(parsed["windRaw"], "180/04KT")
        self.assertEqual(parsed["windDisplay"], "18004KT")
        self.assertEqual(parsed["windDirDeg"], 180)
        self.assertEqual(parsed["windSpeedKt"], 4)
        self.assertIsNone(parsed["windGustKt"])
        self.assertEqual(parsed["windArrow"], "↑")

        selected = u.parse_best_observation_values(metar, "", "WARN_SOURCE")
        self.assertEqual(selected["obsFieldSources"]["wind"], "METAR")
        self.assertEqual(selected["windData"]["windDisplay"], "18004KT")

    def test_papa_few_layers_supersede_warned_0954_metar_ceiling_only(self):
        healthy = u.parse_best_observation_values(INCIDENT_0954_METAR, INCIDENT_PAPA_ATIS, "OK")
        self.assertEqual(healthy["ceilingFt"], 20000)
        self.assertEqual(healthy["obsFieldSources"]["ceiling"], "METAR")
        for status in ("WARN_SOURCE", "USED_LAST_GOOD", "STALE_LAST_GOOD"):
            with self.subTest(status=status):
                selected = u.parse_best_observation_values(
                    INCIDENT_0954_METAR, INCIDENT_PAPA_ATIS, "OK", metar_fetch_status=status,
                )
                self.assertEqual(selected["obsFieldSources"], {**healthy["obsFieldSources"], "ceiling": "ATIS"})
                self.assertEqual(selected["obsSource"], "ATIS")
                self.assertIsNone(selected["ceilingFt"])
                self.assertEqual(u.format_ceiling(selected["ceilingFt"]), "UNL")
                self.assertEqual(selected["metarCeilingFt"], 20000)
                for field in ("windData", "visibilitySm", "altimeter", "tempC", "dewpointC"):
                    self.assertEqual(selected[field], healthy[field])

    def test_fresh_broadcast_requires_explicit_complete_sky_to_supersede_metar(self):
        for layers in ("", "FEW047 BKN///", "FEW047 VV///", "FEW047 //////", "FEW047 SCT///",
                       "FEW047 CEILING UNKNOWN", "FEW047 CEILING 1200 FEET", "NO CEILING DATA",
                       "VISUAL APPROACH FEW047"):
            with self.subTest(layers=layers):
                report = INCIDENT_PAPA_ATIS.replace("FEW047 FEW200", layers) + " NOTICE TO AIRMEN. FEW020."
                selected = u.parse_best_observation_values(
                    INCIDENT_0954_METAR, report, "OK", metar_fetch_status="WARN_SOURCE",
                )
                self.assertEqual(selected["ceilingFt"], 20000)
                self.assertEqual(selected["obsFieldSources"]["ceiling"], "METAR")

    def test_atis_clear_and_spaced_sky_groups_can_establish_unlimited_ceiling(self):
        for layers in ("FEW 047 SCT 200", "CLR", "SKY CLEAR", "CEILING IS UNLIMITED"):
            with self.subTest(layers=layers):
                report = INCIDENT_PAPA_ATIS.replace("FEW047 FEW200", layers)
                selected = u.parse_best_observation_values(
                    INCIDENT_0954_METAR, report, "OK", metar_fetch_status="WARN_SOURCE",
                )
                self.assertIsNone(selected["ceilingFt"])
                self.assertEqual(selected["obsFieldSources"]["ceiling"], "ATIS")

    def test_an_older_atis_does_not_clear_a_newer_retained_metar_ceiling(self):
        newer = INCIDENT_0954_METAR.replace("150954Z", "151104Z")
        selected = u.parse_best_observation_values(
            newer, INCIDENT_PAPA_ATIS, "OK", metar_fetch_status="USED_LAST_GOOD",
            metar_observed=datetime(2026, 12, 15, 11, 4, tzinfo=timezone.utc),
            atis_observed=datetime(2026, 12, 15, 10, 54, tzinfo=timezone.utc),
        )
        self.assertEqual(selected["ceilingFt"], 20000)
        self.assertEqual(selected["obsFieldSources"]["ceiling"], "METAR")

    def test_fresh_valid_metar_keeps_its_lower_ceiling_against_papa_few_layers(self):
        metar = "METAR KMEM 151054Z 24003KT 10SM BKN004 FEW200 00/M01 A2997 RMK AO2"
        observed = datetime(2026, 12, 15, 10, 54, tzinfo=timezone.utc)
        selected = u.parse_best_observation_values(
            metar, INCIDENT_PAPA_ATIS, "OK", metar_fetch_status="OK", metar_observed=observed, atis_observed=observed,
        )
        self.assertEqual(selected["ceilingFt"], 400)
        self.assertEqual(u.format_ceiling(selected["ceilingFt"]), "400 FT")
        self.assertEqual(selected["obsFieldSources"]["ceiling"], "METAR")
        self.assertIsNone(selected["atisCeilingFt"])

    def test_noncurrent_papa_does_not_clear_a_retained_ceiling(self):
        for status in ("WARN_SOURCE", "USED_LAST_GOOD", "STALE_SOURCE"):
            with self.subTest(status=status):
                selected = u.parse_best_observation_values(
                    INCIDENT_0954_METAR, INCIDENT_PAPA_ATIS, status, metar_fetch_status="WARN_SOURCE",
                )
                self.assertEqual(selected["ceilingFt"], 20000)
                self.assertEqual(selected["obsFieldSources"]["ceiling"], "METAR")

    def test_exact_zulu_broadcast_parses_all_active_runways(self):
        self.assertEqual(u.parse_atis_letter(FULL_ZULU_ATIS), "Z")
        self.assertEqual(u.phonetic_for_letter("Z"), "ZULU")
        self.assertEqual(
            u.parse_atis_datetime_utc(FULL_ZULU_ATIS, self.now),
            datetime(2026, 8, 21, 8, 54, tzinfo=timezone.utc),
        )
        self.assertEqual(u.parse_arr_runways(FULL_ZULU_ATIS), "27")
        self.assertEqual(u.parse_dep_runways(FULL_ZULU_ATIS), "18R / 18C / 18L / 27")
        self.assertEqual(
            u.determine_flow(
                u.parse_arr_runways(FULL_ZULU_ATIS),
                u.parse_dep_runways(FULL_ZULU_ATIS),
            ),
            "MIXED",
        )
        self.assertEqual(u.parse_closed_runways(FULL_ZULU_ATIS), "NONE")

    def test_incident_delta_1054_beats_bravo_and_keeps_exact_runways(self):
        now = datetime(2026, 9, 10, 11, 0, tzinfo=timezone.utc)
        bravo = atis("B", "0954Z")

        self.assertTrue(u.is_good_atis(INCIDENT_DELTA_ATIS))
        self.assertEqual(u.atis_report_identity(INCIDENT_DELTA_ATIS), "D:1054Z")
        self.assertEqual(
            u.parse_atis_datetime_utc(INCIDENT_DELTA_ATIS, now),
            datetime(2026, 9, 10, 10, 54, tzinfo=timezone.utc),
        )
        self.assertEqual(u.parse_arr_runways(INCIDENT_DELTA_ATIS), "18L / 18R / 27")
        self.assertEqual(u.parse_dep_runways(INCIDENT_DELTA_ATIS), "18R / 18C / 18L")
        self.assertEqual(
            u.determine_flow(
                u.parse_arr_runways(INCIDENT_DELTA_ATIS),
                u.parse_dep_runways(INCIDENT_DELTA_ATIS),
            ),
            "MIXED",
        )
        for candidates in ([bravo, INCIDENT_DELTA_ATIS], [INCIDENT_DELTA_ATIS, bravo]):
            selected = u.choose_latest_atis_report(candidates, now)
            self.assertEqual(u.atis_report_identity(selected), "D:1054Z")
            self.assertEqual(u.parse_arr_runways(selected), "18L / 18R / 27")
            self.assertEqual(u.parse_dep_runways(selected), "18R / 18C / 18L")

    def test_newest_report_wins_regardless_of_source_order(self):
        old_zulu = atis("Z", "0854Z")
        new_alpha = atis("A", "0954Z", "18C")
        for candidates in ([old_zulu, new_alpha], [new_alpha, old_zulu]):
            selected = u.choose_latest_atis_report(candidates, self.now)
            self.assertEqual(u.parse_atis_letter(selected), "A")

    def test_fetcher_checks_all_sources_before_selecting(self):
        old_zulu = atis("Z", "0854Z")
        new_alpha = atis("A", "0954Z", "18C")
        diagnostics = {}
        with mock.patch.object(u, "fetch_atis_info_api_candidates", return_value=[old_zulu]):
            with mock.patch.object(u, "fetch_url", side_effect=[new_alpha, old_zulu]) as fetch:
                selected = u.fetch_current_atis(
                    ["https://relay.test/cache-busted", "https://relay.test/plain"],
                    self.now,
                    diagnostics=diagnostics,
                )
        self.assertEqual(fetch.call_count, 2)
        self.assertEqual(u.parse_atis_letter(selected), "A")
        self.assertEqual(diagnostics["policy"], "NEWEST_HEADER_TIME")
        self.assertEqual(diagnostics["sourcesChecked"], ["ATIS_INFO_API", "ATIS_RELAY"])
        # Equivalent provider wording can produce more than one normalized text
        # for the same header identity, but every valid candidate is compared.
        self.assertGreaterEqual(diagnostics["candidateCount"], 2)
        self.assertEqual(diagnostics["selectedSources"], ["ATIS_RELAY"])

    def test_fetcher_exposes_only_valid_live_candidates_for_history(self):
        current = u.extract_atis_text(atis("A", "0954Z", "18C"))
        malformed = "MEM ATIS INFO B 1004Z. INCOMPLETE."
        live_candidates = [{"stale": "caller state must be cleared"}]

        with mock.patch.object(
            u,
            "fetch_atis_info_api_candidates",
            return_value=[current, malformed],
        ):
            with mock.patch.object(u, "fetch_url", return_value=current):
                selected = u.fetch_current_atis(
                    ["https://relay.test/current"],
                    self.now,
                    live_candidates=live_candidates,
                )

        self.assertEqual(selected, current)
        self.assertEqual(len(live_candidates), 1)
        self.assertEqual(
            live_candidates[0],
            {
                "isLive": True,
                "isFallback": False,
                "station": "KMEM",
                "observedZ": "2026-08-21T09:54:00Z",
                "letter": "A",
                "variant": "COMBINED",
                "raw": current,
                "sources": ["ATIS_INFO_API", "ATIS_RELAY"],
            },
        )

    def test_history_failure_is_isolated_from_operational_producer(self):
        def failing_maintainer(*_args, **_kwargs):
            raise OSError("archive unavailable")

        with mock.patch("builtins.print") as output:
            result = u.maintain_atis_history_safely([], self.now, failing_maintainer)

        self.assertIsNone(result)
        self.assertTrue(
            any(
                "ATIS history maintenance failed safely" in str(call)
                for call in output.call_args_list
            )
        )

        with mock.patch("builtins.print"):
            malformed_result = u.maintain_atis_history_safely(
                [], self.now, lambda *_args, **_kwargs: None
            )
        self.assertIsNone(malformed_result)

    def test_fetcher_preserves_arrival_and_departure_variants_for_history(self):
        arrival = atis("S", "0954Z").replace("MEM ATIS", "MEM ARR ATIS")
        departure = atis("O", "0954Z", "18C").replace("MEM ATIS", "MEM DEP ATIS")
        live_candidates = []

        with mock.patch.object(u, "fetch_atis_info_api_candidates", return_value=[arrival]):
            with mock.patch.object(u, "fetch_url", return_value=departure):
                u.fetch_current_atis(
                    ["https://relay.test/split"],
                    self.now,
                    live_candidates=live_candidates,
                )

        self.assertEqual(
            {(item["letter"], item["variant"]) for item in live_candidates},
            {("S", "ARR"), ("O", "DEP")},
        )
        self.assertTrue(any(item["raw"].startswith("MEM ARR ATIS") for item in live_candidates))
        self.assertTrue(any(item["raw"].startswith("MEM DEP ATIS") for item in live_candidates))

    def test_fetcher_preserves_structured_provider_variant_metadata(self):
        arrival = u.extract_atis_text(atis("S", "0954Z"))
        live_candidates = []

        def api_candidates(_icao, metadata=None, cache_buster=None, **kwargs):
            self.assertEqual(cache_buster, int(self.now.timestamp()))
            metadata.setdefault(arrival, set()).add("ARR")
            return [arrival]

        with mock.patch.object(u, "fetch_atis_info_api_candidates", side_effect=api_candidates):
            with mock.patch.object(u, "fetch_url", return_value=""):
                u.fetch_current_atis(
                    ["https://relay.test/empty"],
                    self.now,
                    live_candidates=live_candidates,
                )

        self.assertEqual(len(live_candidates), 1)
        self.assertEqual(live_candidates[0]["variant"], "ARR")

    def test_coordinator_allowlist_explicitly_includes_weather_and_history(self):
        self.assertIn("weather.json", kmem_updater.GENERATED_FILES)
        self.assertIn("atis_history.json", kmem_updater.GENERATED_FILES)
        self.assertNotIn(".", kmem_updater.GENERATED_FILES)

    def test_same_time_provider_revision_uses_newer_information_letter(self):
        api_bravo = atis("B", "0954Z")
        relay_charlie = atis("C", "0954Z", "18C")
        persisted = datetime(2026, 8, 21, 9, 54, tzinfo=timezone.utc)
        diagnostics = {}

        with mock.patch.object(u, "fetch_atis_info_api_candidates", return_value=[api_bravo]):
            with mock.patch.object(u, "fetch_url", return_value=relay_charlie):
                selected = u.fetch_current_atis(
                    ["https://relay.test/current"],
                    self.now,
                    known_observed_times={api_bravo: persisted},
                    diagnostics=diagnostics,
                )

        self.assertEqual(u.parse_atis_letter(selected), "C")
        self.assertEqual(diagnostics["selectedSources"], ["ATIS_RELAY"])
        self.assertEqual(
            {item["identity"] for item in diagnostics["candidates"]},
            {"B:0954Z", "C:0954Z"},
        )
        self.assertEqual(
            {item["observedZ"] for item in diagnostics["candidates"]},
            {"2026-08-21T09:54:00Z"},
        )

    def test_direct_atis_info_and_mirror_are_configured(self):
        self.assertEqual(
            u.ATIS_JSON_API_URL_TEMPLATES,
            (
                "https://atis.info/api/{icao}",
                "https://datis.clowd.io/api/{icao}",
            ),
        )

    def test_structured_atis_endpoints_receive_a_per_run_cache_buster(self):
        self.assertEqual(
            u._atis_cache_busted_url("https://atis.info/api/KMEM", 1787288280),
            "https://atis.info/api/KMEM?_=1787288280",
        )
        self.assertEqual(
            u._atis_cache_busted_url("https://example.test/api?station=KMEM", 1787288280),
            "https://example.test/api?station=KMEM&_=1787288280",
        )

        current = atis("A", "0954Z", "18C")
        with mock.patch.object(
            u,
            "fetch_atis_info_api_candidates",
            return_value=[current],
        ) as api_fetch:
            with mock.patch.object(u, "fetch_url", return_value=current):
                selected = u.fetch_current_atis(
                    ["https://relay.test/current"],
                    self.now,
                )

        self.assertEqual(u.parse_atis_letter(selected), "A")
        self.assertEqual(
            api_fetch.call_args.kwargs["cache_buster"],
            int(self.now.timestamp()),
        )

    def test_known_header_time_beats_unknown_notice_time(self):
        unknown_header = (
            "MEM ATIS INFO Z. VISUAL APCH IN USE RY 27. DEPG RWYS 27. "
            "UNAUTH LASER EVENT AT 0915Z 5 MI SW. ADVS YOU HAVE INFO Z."
        )
        known_header = atis("Y", "0854Z")
        self.assertIsNone(u.parse_atis_datetime_utc(unknown_header, self.now))
        selected = u.choose_latest_atis_report([unknown_header, known_header], self.now)
        self.assertEqual(u.parse_atis_letter(selected), "Y")
        self.assertEqual(
            u.parse_atis_datetime_utc(selected, self.now),
            datetime(2026, 8, 21, 8, 54, tzinfo=timezone.utc),
        )

    def test_midnight_rollover_chooses_new_day_report(self):
        now = datetime(2026, 8, 22, 1, 5, tzinfo=timezone.utc)
        before_midnight = atis("Z", "2354Z")
        after_midnight = atis("A", "0054Z", "18C")
        selected = u.choose_latest_atis_report([before_midnight, after_midnight], now)
        self.assertEqual(u.parse_atis_letter(selected), "A")

    def test_equal_header_time_prefers_forward_information_letter(self):
        previous_bravo = atis("B", "0954Z")
        next_charlie = atis("C", "0954Z", "18C")
        persisted = datetime(2026, 8, 21, 9, 54, tzinfo=timezone.utc)

        for candidates in ([previous_bravo, next_charlie], [next_charlie, previous_bravo]):
            selected = u.choose_latest_atis_report(
                candidates,
                self.now,
                known_observed_times={previous_bravo: persisted},
            )
            self.assertEqual(u.parse_atis_letter(selected), "C")

    def test_equal_header_time_rolls_zulu_forward_to_alpha(self):
        previous_zulu = atis("Z", "0954Z")
        next_alpha = atis("A", "0954Z", "18C")
        persisted = datetime(2026, 8, 21, 9, 54, tzinfo=timezone.utc)

        for candidates in ([previous_zulu, next_alpha], [next_alpha, previous_zulu]):
            selected = u.choose_latest_atis_report(
                candidates,
                self.now,
                known_observed_times={previous_zulu: persisted},
            )
            self.assertEqual(u.parse_atis_letter(selected), "A")

    def test_equal_header_time_orders_adjacent_letters_without_cache_anchor(self):
        bravo = atis("B", "0954Z")
        charlie = atis("C", "0954Z", "18C")

        for candidates in ([bravo, charlie], [charlie, bravo]):
            selected = u.choose_latest_atis_report(candidates, self.now)
            self.assertEqual(u.parse_atis_letter(selected), "C")

    def test_equal_header_time_rejects_provider_letter_regression(self):
        old_zulu = atis("Z", "0954Z")
        current_alpha = atis("A", "0954Z", "18C")
        persisted = datetime(2026, 8, 21, 9, 54, tzinfo=timezone.utc)

        selected = u.choose_latest_atis_report(
            [old_zulu, current_alpha],
            self.now,
            known_observed_times={current_alpha: persisted},
        )
        self.assertEqual(u.parse_atis_letter(selected), "A")

    def test_equal_time_ignores_letter_hint_from_day_old_cache(self):
        first_provider = atis("N", "0954Z")
        second_provider = atis("A", "0954Z", "18C")
        old_reference = atis("Z", "0854Z")
        old_observed = datetime(2026, 8, 20, 8, 54, tzinfo=timezone.utc)

        selected = u.choose_latest_atis_report(
            [first_provider, second_provider],
            self.now,
            known_observed_times={old_reference: old_observed},
        )
        self.assertEqual(u.parse_atis_letter(selected), "N")

    def test_unchanged_report_keeps_persisted_date_after_24_hours(self):
        old_zulu = atis("Z", "0854Z")
        now = datetime(2026, 8, 22, 9, 0, tzinfo=timezone.utc)
        persisted = datetime(2026, 8, 21, 8, 54, tzinfo=timezone.utc)
        observed = u.resolve_atis_observed_datetime(old_zulu, now, {old_zulu: persisted})
        self.assertEqual(observed, persisted)
        age = u.source_age_minutes(observed, now)
        self.assertEqual(age, 1446)
        self.assertEqual(u.freshness_status("OK", age, 60, 90), "STALE_SOURCE")

    def test_same_header_identity_keeps_date_across_source_wording(self):
        old_zulu = atis("Z", "0854Z")
        relay_variant = (
            "KMEM ATIS INFORMATION Z 0854Z. WIND 090 AT 05. 10SM A3000. "
            "VISUAL APCH IN USE RY 27. "
            "DEPG RWYS 27. NEW NOTICE WORDING. ADVS YOU HAVE INFO Z."
        )
        now = datetime(2026, 8, 22, 9, 0, tzinfo=timezone.utc)
        persisted = datetime(2026, 8, 21, 8, 54, tzinfo=timezone.utc)
        self.assertEqual(u.atis_report_identity(old_zulu), "Z:0854Z")
        self.assertEqual(u.atis_report_identity(relay_variant), "Z:0854Z")
        self.assertEqual(
            u.resolve_atis_observed_datetime(relay_variant, now, {old_zulu: persisted}),
            persisted,
        )

    def test_yesterdays_cached_report_cannot_beat_current_report(self):
        now = datetime(2026, 8, 22, 10, 18, tzinfo=timezone.utc)
        current_alpha = atis("A", "0854Z", "18C")
        cached_zulu = atis("Z", "0954Z")
        cached_observed = datetime(2026, 8, 21, 9, 54, tzinfo=timezone.utc)
        selected = u.choose_latest_atis_report(
            [current_alpha, cached_zulu],
            now,
            known_observed_times={cached_zulu: cached_observed},
        )
        self.assertEqual(u.parse_atis_letter(selected), "A")
        self.assertEqual(
            u.resolve_atis_observed_datetime(
                selected,
                now,
                {cached_zulu: cached_observed},
            ),
            datetime(2026, 8, 22, 8, 54, tzinfo=timezone.utc),
        )

    def test_live_report_beats_cached_fallback_across_utc_midnight(self):
        now = datetime(2026, 8, 22, 0, 10, tzinfo=timezone.utc)
        cached_zulu = atis("Z", "2354Z")
        live_alpha = atis("A", "0004Z", "18C")
        cached_observed = datetime(2026, 8, 21, 23, 54, tzinfo=timezone.utc)

        selected = u.choose_latest_atis_report(
            [cached_zulu, live_alpha],
            now,
            known_observed_times={cached_zulu: cached_observed},
        )

        self.assertEqual(u.parse_atis_letter(selected), "A")
        self.assertEqual(
            u.resolve_atis_observed_datetime(
                selected,
                now,
                {cached_zulu: cached_observed},
            ),
            datetime(2026, 8, 22, 0, 4, tzinfo=timezone.utc),
        )

    def test_newer_cached_fallback_beats_regressed_live_report_after_midnight(self):
        now = datetime(2026, 8, 22, 0, 10, tzinfo=timezone.utc)
        regressed_live = atis("Z", "2354Z")
        cached_alpha = atis("A", "0004Z", "18C")
        cached_observed = datetime(2026, 8, 22, 0, 4, tzinfo=timezone.utc)

        selected = u.choose_latest_atis_report(
            [regressed_live, cached_alpha],
            now,
            known_observed_times={cached_alpha: cached_observed},
        )

        self.assertEqual(u.parse_atis_letter(selected), "A")
        self.assertEqual(
            u.resolve_atis_observed_datetime(
                selected,
                now,
                {cached_alpha: cached_observed},
            ),
            cached_observed,
        )

    def test_newer_header_with_unusable_body_cannot_displace_valid_report(self):
        valid_old = atis("A", "0854Z")
        malformed_new = (
            "MEM ATIS INFO B 0954Z. CORRUPT PAYLOAD WITHOUT USABLE WEATHER "
            "OR AIRPORT OPERATIONS DATA. ADVS YOU HAVE INFO B."
        )

        self.assertFalse(u.is_good_atis(malformed_new))
        selected = u.choose_latest_atis_report([malformed_new, valid_old], self.now)
        self.assertEqual(u.parse_atis_letter(selected), "A")

        mismatched_handoff = (
            "MEM ATIS INFO B 0954Z. 09005KT 10SM SCT250 25/20 A3000. "
            "VISUAL APCH IN USE RY 18C. DEPG RWYS 18C. "
            "ADVS YOU HAVE INFO A."
        )
        self.assertFalse(u.is_good_atis(mismatched_handoff))

    def test_provider_timeout_does_not_block_current_other_provider(self):
        current = atis("A", "0954Z", "18C")
        diagnostics = {}

        with mock.patch.object(
            u,
            "fetch_atis_info_api_candidates",
            side_effect=TimeoutError("provider timed out"),
        ):
            with mock.patch.object(u, "fetch_url", return_value=current):
                selected = u.fetch_current_atis(
                    ["https://relay.test/current"],
                    self.now,
                    diagnostics=diagnostics,
                )

        self.assertEqual(u.parse_atis_letter(selected), "A")
        self.assertEqual(diagnostics["selectedSources"], ["ATIS_RELAY"])
        self.assertEqual(diagnostics["candidateCount"], 1)

    def test_relay_timeout_does_not_block_current_api_provider(self):
        current = atis("A", "0954Z", "18C")
        diagnostics = {}

        with mock.patch.object(u, "fetch_atis_info_api_candidates", return_value=[current]):
            with mock.patch.object(u, "fetch_url", side_effect=TimeoutError("relay timed out")):
                selected = u.fetch_current_atis(
                    ["https://relay.test/timeout"],
                    self.now,
                    diagnostics=diagnostics,
                )

        self.assertEqual(u.parse_atis_letter(selected), "A")
        self.assertEqual(diagnostics["selectedSources"], ["ATIS_INFO_API"])
        self.assertEqual(diagnostics["candidateCount"], 1)

    def test_all_stale_providers_are_suppressed_at_60_minute_gate(self):
        now = datetime(2026, 8, 21, 10, 54, tzinfo=timezone.utc)
        older_api = atis("Z", "0854Z")
        newest_relay = atis("A", "0954Z", "18C")

        with mock.patch.object(u, "fetch_atis_info_api_candidates", return_value=[older_api]):
            with mock.patch.object(u, "fetch_url", return_value=newest_relay):
                selected = u.fetch_current_atis(["https://relay.test/stale"], now)

        observed = u.resolve_atis_observed_datetime(selected, now)
        age = u.source_age_minutes(observed, now)
        status = u.freshness_status("OK", age, 60, 90)
        ops = u.parse_atis_operations(selected, status)

        self.assertEqual(age, 60)
        self.assertEqual(status, "WARN_SOURCE")
        self.assertEqual(ops["atisDisplay"], "--")
        self.assertEqual(ops["atisLetter"], "--")
        self.assertEqual(ops["arrRunways"], "--")
        self.assertEqual(ops["depRunways"], "--")
        self.assertEqual(ops["closedRunways"], "ATIS STALE")
        self.assertEqual(ops["flow"], "--")
        self.assertFalse(ops["sourceIsCurrent"])

    def test_newest_atis_wins_across_fallback_cache_locations(self):
        local_old = {
            "metar": "LOCAL CACHE METAR",
            "atisText": atis("Z", "0854Z"),
            "atisObservedZ": "2026-08-21T08:54:00Z",
        }
        repo_new = {
            "metar": "REPO CACHE METAR",
            "atisText": atis("A", "0954Z", "18C"),
            "atisObservedZ": "2026-08-21T09:54:00Z",
        }

        with mock.patch.object(
            u,
            "load_json_file",
            side_effect=[local_old, repo_new, {}],
        ):
            selected = u.load_previous_weather()

        # Non-ATIS fields retain the preferred local cache, while the newer ATIS
        # is overlaid from the lower-priority repository fallback.
        self.assertEqual(selected["metar"], "LOCAL CACHE METAR")
        self.assertEqual(u.parse_atis_letter(selected["atisText"]), "A")
        self.assertEqual(selected["atisObservedZ"], "2026-08-21T09:54:00Z")

    def test_warned_or_stale_atis_cannot_drive_display_ops(self):
        for status in ("WARN_SOURCE", "STALE_SOURCE", "SOURCE_TIME_UNKNOWN"):
            ops = u.parse_atis_operations(FULL_ZULU_ATIS, status)
            self.assertEqual(ops["atisDisplay"], "--")
            self.assertEqual(ops["atisLetter"], "--")
            self.assertEqual(ops["atisPhonetic"], "--")
            self.assertEqual(ops["arrRunways"], "--")
            self.assertEqual(ops["depRunways"], "--")
            self.assertEqual(ops["closedRunways"], "ATIS STALE")
            self.assertEqual(ops["flow"], "--")
            self.assertEqual(ops["reportedLetter"], "Z")
            self.assertEqual(ops["reportedArrRunways"], "27")
            self.assertEqual(ops["reportedDepRunways"], "18R / 18C / 18L / 27")
            self.assertEqual(ops["reportedFlow"], "MIXED")

    def test_current_atis_drives_display_ops(self):
        ops = u.parse_atis_operations(FULL_ZULU_ATIS, "OK")
        self.assertEqual(ops["atisDisplay"], "ZULU")
        self.assertEqual(ops["arrRunways"], "27")
        self.assertEqual(ops["depRunways"], "18R / 18C / 18L / 27")
        self.assertEqual(ops["flow"], "MIXED")

    def test_flow_requires_one_direction_family(self):
        self.assertEqual(u.determine_flow("18C", "18R / 18C / 18L"), "SOUTH ↓")
        self.assertEqual(u.determine_flow("27", "27"), "WEST ←")
        self.assertEqual(u.determine_flow("9", "9"), "EAST →")
        self.assertEqual(u.determine_flow("27", "18R / 18C / 18L / 27"), "MIXED")

    def test_exact_screenshot_age_is_warned(self):
        observed = u.parse_atis_datetime_utc(FULL_ZULU_ATIS, self.now)
        age = u.source_age_minutes(observed, self.now)
        self.assertEqual(age, 84)
        self.assertEqual(u.freshness_status("OK", age, 60, 90), "WARN_SOURCE")

    def test_api_list_extraction_reads_every_report(self):
        older = atis("Z", "0854Z")
        newer = atis("A", "0954Z", "18C")
        reports = u._atis_candidates_from_json(
            [{"airport": "KMEM", "datis": older}, {"airport": "KMEM", "datis": newer}]
        )
        self.assertEqual(len(reports), 2)
        selected = u.choose_latest_atis_report(reports, self.now)
        self.assertEqual(u.parse_atis_letter(selected), "A")
        self.assertEqual(
            u.parse_atis_datetime_utc(selected, self.now),
            datetime(2026, 8, 21, 9, 54, tzinfo=timezone.utc),
        )

    def test_api_list_extraction_retains_arrival_and_departure_type_hints(self):
        arrival = atis("S", "0854Z")
        departure = atis("O", "0854Z", "18C")
        metadata = {}
        reports = u._atis_candidates_from_json(
            [
                {"airport": "KMEM", "type": "arrival", "datis": arrival},
                {"airport": "KMEM", "type": "departure", "datis": departure},
            ],
            metadata,
        )

        self.assertEqual(len(reports), 2)
        self.assertEqual(metadata[u.extract_atis_text(arrival)], {"ARR"})
        self.assertEqual(metadata[u.extract_atis_text(departure)], {"DEP"})


class AtisRecheckTests(unittest.TestCase):
    RELAY = "https://atisrelay.com/datis/KMEM?_=1"
    PROVIDERS = ["atis.info", "datis.clowd.io", "atisrelay.com"]

    class CycleTime(datetime):
        @classmethod
        def now(cls, tz=None):
            return cls(2026, 12, 14, 20, 55, tzinfo=timezone.utc)

    def setUp(self):
        self.now = self.CycleTime.now()
        self.previous = atis("A", "2044Z")
        self.current = atis("B", "2054Z", "18C")
        self.known = {self.previous: self.now.replace(minute=44)}

    def transport(self, responses):
        self.requests = []
        def open_url(request, timeout):
            self.requests.append((u.urllib.parse.urlsplit(request.full_url), timeout))
            response = responses.pop(0)
            if isinstance(response, Exception):
                raise response
            return BytesIO(response.encode("utf-8"))
        return open_url

    def fetch(self, responses, known=None):
        candidates = []
        with mock.patch.object(u.urllib.request, "urlopen", side_effect=self.transport(list(responses))), \
                mock.patch.object(u.time, "sleep") as wait:
            selected = u.fetch_current_atis(
                [self.RELAY], self.now, known_observed_times=self.known if known is None else known,
                live_candidates=candidates, recheck_if_unusable=True,
            )
        return selected, candidates, wait

    def test_unchanged_current_broadcast_does_not_retry_if_other_source_fails(self):
        for responses in ([self.previous, "", TimeoutError()], [TimeoutError(), "", self.previous]):
            with self.subTest(responses=responses):
                selected, _, wait = self.fetch(responses)
                self.assertEqual(selected, u.extract_atis_text(self.previous))
                self.assertEqual([url.hostname for url, _ in self.requests], self.PROVIDERS)
                wait.assert_not_called()

    def test_per_endpoint_times_do_not_turn_a_failed_fetch_into_source_availability(self):
        with mock.patch.object(u, "datetime", self.CycleTime), mock.patch("builtins.print") as log:
            selected, _, wait = self.fetch([TimeoutError(), "", "", self.current, self.current])
        self.assertEqual(selected, u.extract_atis_text(self.current))
        wait.assert_called_once()
        lines = [call.args[0] for call in log.call_args_list]
        self.assertIn("D-ATIS first ATIS_INFO_API start=2026-12-14T20:55:00Z end=2026-12-14T20:55:00Z outcome=TimeoutError", lines)
        self.assertEqual(len([line for line in lines if line.startswith("D-ATIS availability ")]), 2)
        for provider in ("ATIS_INFO_API", "ATIS_RELAY"):
            self.assertIn(f"D-ATIS recheck {provider} start=2026-12-14T20:55:00Z end=2026-12-14T20:55:00Z outcome=VALID", lines)
            self.assertIn(f"D-ATIS availability source={provider} identity=B:2054Z available_by=2026-12-14T20:55:00Z", lines)

    def test_both_providers_recover_in_one_pass_and_keep_both_variants(self):
        arrival = json.dumps({"type": "arrival", "datis": self.current})
        departure = self.current.replace("MEM ATIS", "MEM DEP ATIS")
        selected, history, wait = self.fetch([TimeoutError(), "", "", arrival, departure])
        self.assertEqual(selected, u.extract_atis_text(self.current))
        self.assertEqual([item[0].hostname for item in self.requests], self.PROVIDERS + ["atis.info", "atisrelay.com"])
        self.assertEqual({item["variant"] for item in history}, {"ARR", "DEP"})
        self.assertEqual({item["observedZ"] for item in history}, {"2026-12-14T20:54:00Z"})
        for first_index, retry_index in [(0, 3), (2, 4)]:
            first_query = u.urllib.parse.parse_qs(self.requests[first_index][0].query)
            retry_query = u.urllib.parse.parse_qs(self.requests[retry_index][0].query)
            self.assertEqual(len(retry_query["_"]), 1)
            self.assertGreater(int(retry_query["_"][0]), int(first_query["_"][0]))
        wait.assert_called_once_with(u.ATIS_RECHECK_DELAY_SECONDS)

    def test_both_stay_unavailable_or_regressed_with_a_bounded_recheck(self):
        for stale_or_regressed in ("", atis("C", "1954Z"), atis("Z", "2044Z")):
            with self.subTest(report=stale_or_regressed):
                selected, _, wait = self.fetch([stale_or_regressed] * 5)
                self.assertEqual(selected, "D-ATIS unavailable")
                self.assertEqual(len(self.requests), 5)
                wait.assert_called_once_with(u.ATIS_RECHECK_DELAY_SECONDS)

    def test_backoff_skips_mirror_and_rechecks_only_the_independent_provider(self):
        for status, headers in ((429, {}), (503, {"Retry-After": "120"})):
            with self.subTest(status=status):
                error = u.urllib.error.HTTPError("https://atis.info/api/KMEM", status, "backoff", headers, None)
                selected, _, wait = self.fetch([error, TimeoutError(), self.current])
                self.assertEqual(selected, u.extract_atis_text(self.current))
                self.assertEqual([url.hostname for url, _ in self.requests], ["atis.info", "atisrelay.com", "atisrelay.com"])
                wait.assert_called_once_with(u.ATIS_RECHECK_DELAY_SECONDS)

    def test_two_throttled_families_skip_the_recheck(self):
        errors = [u.urllib.error.HTTPError(url, 429, "backoff", {}, None)
                  for url in ("https://atis.info/api/KMEM", self.RELAY)]
        selected, _, wait = self.fetch(errors)
        self.assertEqual(selected, "D-ATIS unavailable")
        self.assertEqual([url.hostname for url, _ in self.requests], ["atis.info", "atisrelay.com"])
        wait.assert_not_called()

    def generate_weather(self, previous, responses, elapsed, *, trend_history=None):
        fixture = json.loads((Path(__file__).parent / "weather.json").read_text(encoding="utf-8"))
        fixture.update(previous)
        with ExitStack() as stack:
            stack.enter_context(mock.patch.object(u, "datetime", self.CycleTime))
            stack.enter_context(mock.patch.object(u.time, "monotonic", side_effect=[100, 100 + elapsed]))
            wait = stack.enter_context(mock.patch.object(u.time, "sleep"))
            stack.enter_context(mock.patch.object(u.urllib.request, "urlopen", side_effect=self.transport(responses)))
            for name, value in {"load_previous_weather": fixture, "load_trend_history": trend_history or [],
                                "fetch_first_nonempty": fixture["taf"], "fetch_ahas_bwc": fixture,
                                "fetch_mil_notams": fixture}.items():
                stack.enter_context(mock.patch.object(u, name, return_value=value))
            for name in ("snapshot_current_weather_before_overwrite", "maintain_bwc_history_safely",
                         "maintain_atis_history_safely", "save_last_good_weather", "save_repo_last_good_weather",
                         "save_trend_history"):
                stack.enter_context(mock.patch.object(u, name))
            stack.enter_context(mock.patch("builtins.print"))
            writer = stack.enter_context(mock.patch.object(u, "write_weather_json"))
            u.build_weather_json()
        return writer.call_args.args[1], wait

    def test_jan2_fog_to_mist_at_first_charlie_publication(self):
        # Weather portions from 89dae610, c84ddaa9 and e35b0e4e. The TEMPO
        # fog is forecast only. The first Charlie issue still has Bravo's METAR.
        old = "METAR KMEM 021354Z 00000KT 1/2SM R36L/6000FT FG OVC004 13/13 A3011 RMK AO2 DZE19 SLP195 P0000 T01330133 $"
        new = "METAR KMEM 021454Z 00000KT 3/4SM R36L/6000FT BR VV003 14/14 A3012 RMK AO2 SLP200 6001 T01440144 53010 $"
        bravo = "MEM ATIS INFO B 1354Z. 00000KT 1/2SM R36L/6000VP6000FT FG OVC004 13/13 A3011 (THREE ZERO ONE ONE) RMK AO2 DZE19 SLP195 P0000 T01330133."
        charlie = "MEM ATIS INFO C 1454Z. 00000KT 3/4SM R36L/6000VP6000FT BR VV003 14/14 A3012 (THREE ZERO ONE TWO) RMK AO2 SLP200 60001 T01440144 53010."
        taf = "TAF KMEM 021446Z 0215/0318 06003KT 2SM BR VCSH OVC004 TEMPO 0215/0217 10005KT 1/2SM -DZ FG OVC002"
        prev = {"metar": old, "metarObservedZ": "2027-01-02T13:54:00Z", "atisText": bravo,
                "atisObservedZ": "2027-01-02T13:54:00Z", "atisReportIdentity": "B:1354Z", "taf": ""}
        for hour, minute, metar, broadcast, expected, status, sources in (
            (14, 45, old, bravo, "FG", "OK", ["ATIS", "METAR"]),
            (14, 55, old, charlie, "BR", "WARN_SOURCE", ["ATIS"]),
            (15, 5, new, charlie, "BR", "OK", ["ATIS", "METAR"]),
        ):
            class CycleTime(datetime):
                @classmethod
                def now(cls, tz=None):
                    return cls(2027, 1, 2, hour, minute, tzinfo=timezone.utc)

            with self.subTest(hour=hour, minute=minute), mock.patch.object(self, "CycleTime", CycleTime):
                prev["taf"] = taf if minute != 45 else ""
                prev, _ = self.generate_weather(
                    prev, [metar, metar, broadcast, "", broadcast, metar], elapsed=30,
                )
                alert = prev["wxPrimaryAlert"]
                self.assertEqual((alert["code"], alert["sources"]), (expected, sources))
                self.assertEqual(prev["metar"], metar)
                self.assertEqual(prev["metarFetchStatus"], status)
                if minute == 55:
                    self.assertEqual(prev["metarObservedZ"], "2027-01-02T13:54:00Z")
                    self.assertEqual(prev["atisObservedZ"], "2027-01-02T14:54:00Z")
                    self.assertEqual((prev["visibilitySm"], prev["ceilingFt"]), (0.75, 300))
                    self.assertEqual(prev["wxAlertLogText"], "BR ATIS")
                    self.assertEqual(prev["wxAlertTone"], "blue")
                    self.assertFalse(prev["wxAlertPulse"])
                    self.assertEqual(prev["taf"], taf)

    def test_mike_publishes_steady_wind_with_older_gust_preserved_only_in_the_raw_speci(self):
        class MikeTime(datetime):
            @classmethod
            def now(cls, tz=None):
                return cls(2026, 12, 22, 14, 55, 47, tzinfo=timezone.utc)

        taf = "TAF KMEM 221140Z 2212/2318 18010KT P6SM SCT020 FM221500 17013G20KT P6SM SCT035 BKN060"
        with mock.patch.object(self, "CycleTime", MikeTime):
            payload, wait = self.generate_weather(
                {"metar": MIKE_SPECI, "metarObservedZ": "2026-12-22T14:29:00Z",
                 "atisText": atis("L", "1429Z").replace("09005KT", "17012G19KT"),
                 "atisObservedZ": "2026-12-22T14:29:00Z", "atisReportIdentity": "L:1429Z",
                 "windSpeedKt": 12, "windGustKt": 19, "taf": taf},
                [MIKE_SPECI, MIKE_SPECI, MIKE_ATIS, "", MIKE_ATIS, MIKE_SPECI], elapsed=30,
                trend_history=[{"timestampZ": "2026-12-22T12:05:47Z", "windSpeedKt": 8, "windGustKt": None}],
            )
        wait.assert_called_once_with(30)
        self.assertEqual(payload["metar"], MIKE_SPECI)
        self.assertEqual(payload["metarObservedZ"], "2026-12-22T14:29:00Z")
        self.assertEqual(payload["atisObservedZ"], "2026-12-22T14:54:00Z")
        self.assertEqual((payload["metarFetchStatus"], payload["atisFetchStatus"]), ("OK", "OK"))
        self.assertEqual(payload["obsFieldSources"]["wind"], "ATIS")
        self.assertEqual(payload["windTrendText"], "STEADY")
        for key, value in u.parse_wind("17010KT").items():
            self.assertEqual(payload[key], value, key)
        self.assertEqual(payload["taf"], taf)

    def test_atis_and_metar_recover_in_the_same_generator_cycle(self):
        old = "SPECI KMEM 142045Z 33012KT 8SM R36L/2200FT -DZ BKN012 OVC020 04/02 A2976"
        new = "METAR KMEM 142054Z 33013KT 8SM -DZ OVC014 04/02 A2975"
        payload, wait = self.generate_weather(
            {"metar": old, "metarObservedZ": "2026-12-14T20:45:00Z", "atisText": self.previous,
             "atisObservedZ": "2026-12-14T20:44:00Z"},
            [old, old, "", "", "", "", self.current, new],
            elapsed=30,
        )
        self.assertEqual(payload["atisText"], u.extract_atis_text(self.current))
        self.assertEqual(payload["atisObservedZ"], "2026-12-14T20:54:00Z")
        self.assertEqual(payload["atisSelectedSource"], "ATIS_RELAY")
        self.assertEqual(payload["metar"], new)
        self.assertEqual(payload["metarObservedZ"], "2026-12-14T20:54:00Z")
        self.assertEqual(payload["metarCeilingFt"], 1400)
        self.assertEqual([call.args[0] for call in wait.call_args_list], [u.ATIS_RECHECK_DELAY_SECONDS, 30])
        self.assertEqual([url.hostname for url, _ in self.requests], [
            "aviationweather.gov", "tgftp.nws.noaa.gov", *self.PROVIDERS,
            "atis.info", "atisrelay.com", "aviationweather.gov",
        ])

    def test_kilo_selects_newer_numeric_ceiling_while_metar_recheck_is_behind(self):
        # 025bf7e (08:55:53Z generation, served at 09:04Z). No live requests.
        class KiloTime(datetime):
            @classmethod
            def now(cls, tz=None):
                return cls(2027, 1, 1, 8, 55, 53, tzinfo=timezone.utc)

        old = "METAR KMEM 010754Z 17004KT 10SM OVC045 08/M03 A3017 RMK AO2 SLP216 T00831028 $"
        kilo = ("MEM ATIS INFO K 0854Z. 18004KT 10SM FEW050 BKN250 08/M02 A3016 "
                "(THREE ZERO ONE SIX) RMK AO2 SLP213 T00781017 50001. SIMUL VISUAL APCHS IN USE RY 18L, 18R. "
                "ADVS YOU HAVE INFO K")
        with mock.patch.object(self, "CycleTime", KiloTime):
            result, _ = self.generate_weather(
                {"metar": old, "metarObservedZ": "2027-01-01T07:54:00Z", "ceilingFt": 4500,
                 "taf": "TAF KMEM 010852Z 0109/0212 17006KT P6SM OVC040",
                 "atisText": "MEM ATIS INFO J 0754Z. 17004KT 10SM OVC045 08/M03 A3017. ADVS YOU HAVE INFO J",
                 "atisObservedZ": "2027-01-01T07:54:00Z", "atisReportIdentity": "J:0754Z", "atisLetter": "J"},
                [old, old, kilo, "", kilo, old], elapsed=30,
                trend_history=[{"timestampZ": "2027-01-01T06:05:49Z", "ceilingFt": None}],
            )
        self.assertEqual(result["metarFetchStatus"], "WARN_SOURCE")
        self.assertEqual(result["metarObservedZ"], "2027-01-01T07:54:00Z")
        self.assertEqual(result["atisObservedZ"], "2027-01-01T08:54:00Z")
        self.assertEqual((result["metarCeilingFt"], result["atisCeilingFt"]), (4500, 25000))
        self.assertEqual((result["obsSource"], result["obsFieldSources"]["ceiling"]), ("ATIS", "ATIS"))
        self.assertEqual((result["ceilingFt"], result["ceilingDisplay"], result["ceilingTrendText"]),
                         (25000, "25000 FT", "RISING"))
        self.assertEqual((result["windDisplay"], result["visibilityDisplay"], result["tempDpDisplay"]),
                         ("18004KT", "10 SM", "08/M02"))

    def test_full_generator_publishes_papa_unlimited_while_the_metar_recheck_is_behind(self):
        class IncidentTime(datetime):
            @classmethod
            def now(cls, tz=None):
                return cls(2026, 12, 15, 10, 56, tzinfo=timezone.utc)

        metar = INCIDENT_0954_METAR
        previous_taf = "TAF KMEM 151037Z 1511/1612 24004KT P6SM FEW040"
        with mock.patch.object(self, "CycleTime", IncidentTime):
            # Pin Oscar from the 10:45Z publication (b98c559). Today's live
            # ATIS would make Papa appear to regress in this historical cycle.
            payload, wait = self.generate_weather(
                {"metar": metar, "metarObservedZ": "2026-12-15T09:54:00Z", "taf": previous_taf,
                 "atisText": "MEM ATIS INFO O 0954Z. 29004KT 10SM FEW015 BKN200 01/M01 A2996. "
                             "ILS APCH IN USE RY 36C. ADVS YOU HAVE INFO O.",
                 "atisObservedZ": "2026-12-15T09:54:00Z", "atisReportIdentity": "O:0954Z", "atisLetter": "O"},
                [metar, metar, INCIDENT_PAPA_ATIS, "", INCIDENT_PAPA_ATIS, metar],
                elapsed=30,
            )

        wait.assert_called_once_with(30)
        self.assertEqual(payload["metarFetchStatus"], "WARN_SOURCE")
        self.assertEqual(payload["metarObservedZ"], "2026-12-15T09:54:00Z")
        self.assertEqual(payload["atisObservedZ"], "2026-12-15T10:54:00Z")
        self.assertEqual(payload["metarCeilingFt"], 20000)
        self.assertIsNone(payload["ceilingFt"])
        self.assertEqual(payload["ceilingDisplay"], "UNL")
        self.assertEqual(payload["obsFieldSources"]["ceiling"], "ATIS")
        self.assertEqual(payload["windDisplay"], "24003KT")
        self.assertEqual(payload["taf"], previous_taf)

    def test_failed_recovery_keeps_cached_header_date_age_and_stale_display(self):
        metar = "METAR KMEM 142054Z 33013KT 8SM -DZ OVC014 04/02 A2975"
        payload, _ = self.generate_weather(
            {"metar": metar, "metarObservedZ": "2026-12-14T20:54:00Z", "atisText": self.previous,
             "atisObservedZ": "2026-12-13T20:44:00Z"},
            [metar, metar, "", "", self.previous, self.previous, ""],
            elapsed=30,
        )
        self.assertEqual(payload["atisText"], u.extract_atis_text(self.previous))
        self.assertEqual(payload["atisObservedZ"], "2026-12-13T20:44:00Z")
        self.assertEqual(payload["atisAgeMinutes"], 24 * 60 + 11)
        self.assertEqual(payload["atisFetchStatus"], "STALE_LAST_GOOD")
        self.assertEqual(payload["atisDisplay"], "--")

    def test_generator_preserves_previous_visibility_through_missing_reports_until_recovery(self):
        older = "METAR KMEM 142044Z 33013KT 8SM CLR 04/02 A2975"
        new = "METAR KMEM 142054Z 33013KT ////SM CLR 04/02 A2975"
        atis_missing = self.current.replace("10SM ", "")
        previous = {
            "metar": older, "metarObservedZ": "2026-12-14T20:44:00Z", "metarFetchStatus": "OK",
            "atisText": self.previous, "atisObservedZ": "2026-12-14T20:44:00Z", "atisReportIdentity": "A:2044Z",
            "visibilitySm": 8, "visibilityDisplay": "8 SM", "obsFieldSources": {"visibility": "METAR"},
        }
        expected = {"value": 8, "display": "8 SM", "source": "METAR", "observedZ": "2026-12-14T20:44:00Z"}
        for _ in range(2):
            missing, _ = self.generate_weather(previous, [new, new, atis_missing, "", atis_missing], elapsed=30)
            self.assertEqual(missing["metar"], new)
            self.assertEqual(missing["metarObservedZ"], "2026-12-14T20:54:00Z")
            self.assertEqual(missing["atisObservedZ"], "2026-12-14T20:54:00Z")
            self.assertIsNone(missing["visibilitySm"])
            self.assertEqual(missing["obsFieldSources"]["visibility"], "NONE")
            self.assertEqual(missing["visibilityLastKnown"], expected)
            previous = missing

        restored = new.replace("////SM", "10SM")
        recovered, _ = self.generate_weather(previous, [restored, restored, atis_missing, "", atis_missing], elapsed=30)
        self.assertEqual(recovered["visibilitySm"], 10)
        self.assertEqual(recovered["obsFieldSources"]["visibility"], "METAR")
        self.assertNotIn("visibilityLastKnown", recovered)


class OperationalAgeTests(unittest.TestCase):
    def test_original_time_controls_authority_even_with_a_new_letter(self):
        from datetime import timedelta
        observed = datetime(2026, 12, 30, 10, 54, tzinfo=timezone.utc)
        for minute in (59, 60, 61, 89, 90, 91):
            for letter in ("G", "H"):
                report = atis(letter, "1054Z")
                now = observed + timedelta(minutes=minute, seconds=59)
                age = u.source_age_minutes(observed, now, completed=True)
                self.assertEqual(age, minute)
                status = u.freshness_status("OK", age, 60, 90)
                ops = u.parse_atis_operations(report, status)
                self.assertEqual(ops["sourceIsCurrent"], minute < 60)
                self.assertEqual(ops["reportedLetter"], letter)
        retained = u.parse_atis_operations(atis("H", "1054Z"), "USED_LAST_GOOD")
        self.assertFalse(retained["sourceIsCurrent"])
        self.assertEqual(retained["reportedLetter"], "H")


if __name__ == "__main__":
    unittest.main(verbosity=2)
