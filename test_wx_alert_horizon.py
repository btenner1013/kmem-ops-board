import unittest
from datetime import datetime, timedelta, timezone
from update_weather_local import detect_weather_alerts, taf_timing_bucket

NOW = datetime(2026, 12, 4, 11, 50, tzinfo=timezone.utc)
TAF = """TAF KMEM 041124Z 0412/0518 19006KT P6SM SCT008 OVC016
 TEMPO 0412/0416 BKN008
 FM041600 22011G18KT P6SM SCT015 BKN025
 FM042100 21010KT P6SM BKN040
 FM050000 19005KT P6SM SCT040 BKN250
 FM050600 19005KT 3SM BR SCT002
 TEMPO 0509/0512 1/2SM FG VV002
 FM051200 22003KT P6SM BKN015"""

class AlertHorizon(unittest.TestCase):
    def test_cutoff_seconds_and_expiry(self):
        for code, hours in [('BR', 3), ('SHRA', 3), ('-TSRA', 6), ('VCTS', 6),
                            ('FZRA', 6), ('FZFG', 6), ('FG', 6), ('LLWS', 6), ('VA/TSRA', 6)]:
            with self.subTest(code=code):
                start = NOW + timedelta(hours=hours)
                end = start + timedelta(hours=12)
                forecast = {'code': code, 'tafStartIso': start.isoformat(), 'tafEndIso': end.isoformat()}
                self.assertEqual(taf_timing_bucket(forecast, NOW), {3:1, 6:2}[hours])
                self.assertIsNone(taf_timing_bucket(forecast, NOW - timedelta(seconds=1)))
                self.assertEqual(taf_timing_bucket(forecast, start), 0)
                self.assertIsNone(taf_timing_bucket(forecast, end))
                self.assertIsNone(taf_timing_bucket({**forecast,'tafEndIso':''}, NOW))

    def test_overnight_screenshot_is_quiet_now_but_fog_leads_when_eligible(self):
        self.assertEqual(detect_weather_alerts('', TAF, now_z=NOW), [])
        self.assertEqual(detect_weather_alerts('', TAF, now_z=NOW.replace(day=5,hour=2,minute=59)), [])
        shifted = NOW.replace(day=5,hour=3,minute=0)
        a, = detect_weather_alerts('', TAF, now_z=shifted)
        self.assertEqual((a['code'],a['tafWindow']), ('FG','09-12Z'))
        a, = detect_weather_alerts('KMEM 050253Z 18008KT 4SM -RA OVC009', TAF, now_z=shifted)
        self.assertEqual((a['code'],a['sources']), ('-RA',['METAR']))

    def test_active_forecast_stays_forecast_and_full_window_is_kept(self):
        taf='TAF KMEM 041124Z 0412/0518 19006KT P6SM SCT030 FM050300 19005KT 3SM -RA BKN018'
        a,=detect_weather_alerts('',taf,now_z=NOW.replace(day=5,hour=0,minute=0))
        self.assertEqual(a['sources'],['TAF'])
        self.assertEqual(a['tafWindow'],'03-18Z')
        a,=detect_weather_alerts('',taf,now_z=NOW.replace(day=5,hour=3,minute=0))
        self.assertEqual(a['sources'],['TAF'])

    def test_llws_forecast_not_observation(self):
        taf='TAF KMEM 041124Z 0412/0518 19006KT P6SM SCT030 FM041700 19005KT P6SM SCT030 WS020/22045KT'
        a,=detect_weather_alerts('',taf,now_z=NOW)
        self.assertEqual((a['code'],a['sources']),('LLWS',['TAF']))

if __name__ == '__main__':
    unittest.main()
