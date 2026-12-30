"""Offline producer and commit contract. No real requests, processes or Git."""
import io
import json
import subprocess
import unittest
from contextlib import redirect_stdout
from datetime import datetime, timedelta, timezone
from pathlib import Path
from unittest.mock import Mock, patch
from urllib.error import HTTPError

import kmem_updater as up
import update_weather_local as weather


START = datetime(2026, 12, 30, 1, 55, 48, tzinfo=timezone.utc)
OLD = START.replace(hour=0, minute=54, second=0)
NEW = OLD + timedelta(hours=1)
NOW = START + timedelta(seconds=67)
BACKOFF = "METAR recheck skipped: no eligible first AWC request or provider backoff in effect."
CURRENT = "METAR recheck skipped: first candidate current (2026-12-30T01:54:00Z)."


def output(first=OLD, second=OLD, recheck=OLD, decision="UNCHANGED"):
    """Code-generated example lines. Timestamps and responses are hypothetical."""
    stream = io.StringIO()
    with redirect_stdout(stream):
        for seconds, provider, value in ((0, "AWC", first), (1, "NWS_NOAA", second), (60, "AWC", recheck)):
            if isinstance(value, str):
                print(value)
                continue
            start = START + timedelta(seconds=seconds)
            error = value if isinstance(value, Exception) else None
            weather.log_metar_attempt("recheck" if seconds == 60 else "first", provider, start,
                                      start + timedelta(seconds=1), None if error else value, error,
                                      decision if seconds == 60 and not error and value else None)
    return stream.getvalue()


def http(status, after=None):
    return HTTPError("https://invalid.example/", status, "private", {"Retry-After": after} if after else {}, None)


class MetarRecordTests(unittest.TestCase):
    def test_actual_generator_format_with_separate_observation_and_receipt(self):
        record = up._metar_commit_record(output(recheck=NEW, decision="ACCEPTED"), {})
        self.assertEqual(record, "KMEM-METAR-v1: A=20261230T015548Z,20261230T015549Z,VALID,20261230T005400Z,-,- "
                         "N=20261230T015549Z,20261230T015550Z,VALID,20261230T005400Z,-,- "
                         "R=20261230T015648Z,20261230T015649Z,ACCEPTED,20261230T015400Z,-,-")
        self.assertLessEqual(len(record.encode("ascii")), 300)

    def test_unchanged_regressed_and_empty_are_separate(self):
        for response, suffix in [(OLD, "UNCHANGED,20261230T005400Z,-,-"),
                                 (OLD - timedelta(hours=1), "UNCHANGED,20261229T235400Z,-,-"),
                                 (None, "NO_VALID_REPORT,-,-,-")]:
            self.assertTrue(up._metar_commit_record(output(recheck=response), {}).endswith(suffix))

    def test_timeout_and_exception_name_privacy(self):
        class PrivateName(Exception):
            pass
        record = up._metar_commit_record(output(first=TimeoutError(), second=PrivateName(), recheck=NEW, decision="ACCEPTED"), {})
        self.assertIn(",TIMEOUT,-,-,-", record)
        self.assertIn(",ERROR,-,-,-", record)
        self.assertTrue(up._metar_commit_record(output(first=NEW, recheck=CURRENT), {}).endswith(" R=CURRENT"))
        self.assertNotIn("PrivateName", record)

    def test_provider_backoff_and_retry_after(self):
        for code, after, expected in [(429, None, "-"), (429, "120", "120"),
                                      (503, "Wed, 30 Dec 2026 02:00:00 GMT", "20261230T020000Z"),
                                      (429, "PRIVATE", "?"), (429, "9999999999", "?")]:
            record = up._metar_commit_record(output(first=http(code, after), recheck=BACKOFF), {})
            self.assertIn(f",HTTP,-,{code},{expected} N=", record)
            self.assertTrue(record.endswith(" R=BACKOFF"))
        valid = output(first=http(503), second=http(403), recheck=http(429, "90"))
        self.assertTrue(up._metar_commit_record(valid, {}).endswith(",HTTP,-,429,90"))

    def test_reject_incomplete_contradictory_or_unparseable_events(self):
        good = output()
        for raw in ["", None, good + good, good + "x" * 131072, good.replace("METAR first AWC", "bad"),
                    good.replace("01:55:48", "01:55:59"), good.replace("00:54:00", "00:80:00"),
                    good.replace("NWS_NOAA", "FTP"), good.replace("UNCHANGED", "SECRET"),
                    output(first=http(429)), output(recheck=BACKOFF),
                    output(first=http(403, "x" * 500), recheck=BACKOFF)]:
            self.assertEqual(up._metar_commit_record(raw, {}), "")

    def test_no_raw_logs_or_headers_can_reach_public_message(self):
        raw = output(recheck=http(429, "private.test/secret-value?x=1")) + "RAW secret-value\n"
        record = up._metar_commit_record(raw, {"NMS_CLIENT_SECRET": "secret-value"})
        self.assertTrue(record.endswith(",HTTP,-,429,?"))
        for word in ("RAW", "private", "secret", "REDACTED", "https", "\n"):
            self.assertNotIn(word, record)
        raw = output(recheck=http(429, "123456"))
        self.assertNotIn("123456", up._metar_commit_record(raw, {"CLIENT_ID": "123456"}))


class MockPublicationTests(unittest.TestCase):
    """Exercise actual coordinator branching with fake scratch files, Git and generator."""
    def run_simulation(self, outputs, *, role="PRIMARY", fail=False, weather_path=True, previous="", retry_push=False):
        repo = Mock()
        coordinator = up.UpdaterCoordinator(repo, role, Path("mock"), now_fn=lambda: NOW)
        coordinator._verify_mutation_clock = Mock()
        coordinator._require_clock_continuity = Mock()
        coordinator._primary_handoff_offer = Mock(return_value=None)
        coordinator._push_publication = Mock(wraps=coordinator._push_publication)
        scratch = Mock(closed=False, path=Path("mock"))
        scratch.run.return_value.stdout = ""
        scratch.read_json.return_value = {}
        scratch.status_paths.return_value = {up.LEASE_FILE, up.STATUS_FILE}
        if weather_path:
            scratch.status_paths.return_value.add(up.WEATHER_FILE)
        scratch.commit.return_value = "a" * 40
        coordinator._new_scratch = Mock(return_value=scratch)
        coordinator._remote_move_is_retryable = Mock(return_value=(True, "first"))
        if len(outputs) == 2:
            coordinator._remote_move_is_retryable.side_effect = [(True, "next"), (True, "next")]
        trace = Mock(previous=previous)
        ownership = up.LeaseOwnership(up.active_lease(role, "base", START), "first", "base", scratch)
        scratch.push_main.side_effect = [False, True] if retry_push else [True]
        scratch.run.return_value.returncode = 1
        repo.sha.return_value = "first"
        repo.read_json.return_value = ownership.lease
        data = dict(allFeedsUpdatedZ=up.format_utc(START), atisSelectedSource="ATIS_INFO_API",
                    atisSourcePolicy="NEWEST_HEADER_TIME", atisSourcesChecked=["ATIS_INFO_API"],
                    atisLiveCandidateCount=0, atisLiveCandidates=[], workflowMetadata={
                        "lastWorkflowTimestampZ": up.format_utc(START), "lastWorkflowActor": f"KMEM_{role}_UPDATER"})
        artifact = json.dumps(data).encode()
        responses = [subprocess.CompletedProcess([], int(fail), stdout=s, stderr=output()) for s in outputs]
        with patch.object(up, "run_bounded_process", side_effect=responses) as process, \
                patch.object(Path, "read_bytes", side_effect=[b"{}", artifact] * len(outputs)), \
                patch.object(up, "read_host_health_archive_bounded", return_value=None), \
                patch.object(up, "update_host_health_history", return_value={}), \
                patch.object(up, "validate_host_health_storage_budget"):
            self.assertEqual(coordinator._publish_owned_cycle(ownership, START, trace), not fail)
        self.assertEqual(process.call_count, len(outputs))
        scratch.commit.assert_called_once()
        coordinator._push_publication.assert_called_once()
        self.assertEqual(scratch.push_main.call_count, 2 if retry_push else 1)
        changed, message = scratch.commit.call_args.args
        self.assertEqual(set(changed), scratch.status_paths.return_value)
        self.assertEqual(message.splitlines()[0], f"KMEM weather update {up.format_utc(NOW)} [{role}]")
        return message

    def test_only_one_trailer_with_previous_attempt_for_either_role(self):
        previous = "\n\nKMEM-Previous-Attempt: lease=0123456789ab stage=UTC_CHECK outcome=HOST_CLOCK_UNVERIFIED"
        for role in ("PRIMARY", "BACKUP"):
            message = self.run_simulation([output()], role=role, previous=previous)
            self.assertIn(previous + "\nKMEM-METAR-v1: ", message)
            self.assertEqual(message.count("KMEM-METAR-v1"), 1)

    def test_missing_marker_failed_run_and_status_only_do_not_publish_evidence(self):
        for message in (self.run_simulation([""]), self.run_simulation([output()], fail=True),
                        self.run_simulation([output()], weather_path=False)):
            self.assertNotIn("KMEM-METAR", message)

    def test_only_final_generation_survives_a_remote_move(self):
        message = self.run_simulation([output(), output(recheck=TimeoutError())])
        self.assertIn(",TIMEOUT,", message)
        self.assertNotIn("UNCHANGED", message)
        self.assertNotIn("KMEM-METAR", self.run_simulation([output(), ""]))

    def test_broken_optional_parser_cannot_block_publication(self):
        with patch.object(up, "_metar_commit_record", side_effect=RuntimeError("private")):
            self.assertNotIn("\n", self.run_simulation([output()]))

    def test_retry_reuses_the_single_prepared_commit(self):
        message = self.run_simulation([output()], retry_push=True)
        self.assertEqual(message.count("KMEM-METAR-v1:"), 1)
