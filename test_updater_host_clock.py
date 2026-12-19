"""Independent UTC gate tests, including real compare-and-swap against local Git."""
import socket
import ssl
import unittest
from datetime import timedelta
from email.message import Message
from email.utils import format_datetime
from unittest import mock
from urllib.error import HTTPError, URLError

import kmem_updater as updater
import test_kmem_updater as fixtures


def github_clock(*, age="0", omit_date=False, duplicated_date=False, unavailable=False,
                 raw_date=None, failures=(), requests=None):
    """Fake HTTPS Date endpoint; never makes an external request."""
    attempts = [] if requests is None else requests
    errors = iter(failures)

    def opened(req, *, timeout):
        if req.get_method() != "HEAD" or not req.full_url.startswith(updater.HOST_CLOCK_CHECK_URL + "?"):
            raise AssertionError("Clock must use the canonical HTTPS endpoint and a nonce")
        if not 0 < timeout <= updater.HOST_CLOCK_CHECK_TIMEOUT_SECONDS or req.get_header("Cache-control") != "no-cache, no-store":
            raise AssertionError("Clock requires a bounded network timeout")
        attempts.append((req.full_url, timeout))
        failure = next(errors, None)
        if failure is not None:
            raise failure
        if unavailable:
            raise URLError("proxy diagnostic that must not be propagated")
        headers = Message()
        if not omit_date:
            headers["Date"] = raw_date or format_datetime(fixtures.FIXED_NOW, usegmt=True)
        if duplicated_date:
            headers["Date"] = format_datetime(fixtures.FIXED_NOW, usegmt=True)
        if age is not None:
            headers["Age"] = age
        response = mock.MagicMock(status=200, headers=headers)
        response.geturl.return_value = req.full_url
        response.__enter__.return_value = response
        return response

    return mock.patch.object(updater.urllib.request, "build_opener",
                             return_value=mock.Mock(open=opened))


def clock_http_error(status, **headers):
    response_headers = Message()
    for name, value in headers.items():
        response_headers[name.replace("_", "-")] = value
    return HTTPError(updater.HOST_CLOCK_CHECK_URL, status, "private proxy details", response_headers, None)


class HostClockVerificationTests(unittest.TestCase):
    def test_accepts_fresh_https_utc_with_or_without_age(self):
        for age in ("0", None):
            with self.subTest(age=age), github_clock(age=age):
                updater.verify_host_clock(lambda: fixtures.FIXED_NOW)

    def test_rejects_both_directions_of_hour_skew(self):
        for hours in (1, -1):
            with self.subTest(hours=hours), github_clock():
                with self.assertRaises(updater.GitSafetyError) as raised:
                    updater.verify_host_clock(lambda: fixtures.FIXED_NOW + timedelta(hours=hours))
                self.assertEqual(raised.exception.code, "HOST_CLOCK_SKEW")

    def test_rejects_missing_cached_ambiguous_or_unreachable_time(self):
        for options in ({"omit_date": True}, {"age": "120"},
                        {"duplicated_date": True}, {"unavailable": True}):
            with self.subTest(options=options), github_clock(**options):
                with self.assertRaises(updater.GitSafetyError) as raised:
                    updater.verify_host_clock(lambda: fixtures.FIXED_NOW)
                self.assertEqual(raised.exception.code, "HOST_CLOCK_UNVERIFIED")
                self.assertNotIn("proxy diagnostic", str(raised.exception))

    def test_rejects_wall_step_during_probe_even_with_healthy_end_time(self):
        wall = iter((fixtures.FIXED_NOW - timedelta(seconds=20), fixtures.FIXED_NOW))
        with github_clock(), self.assertRaises(updater.GitSafetyError) as raised:
            updater.verify_host_clock(lambda: next(wall))
        self.assertEqual(raised.exception.code, "HOST_CLOCK_CHANGED")

    def test_one_fresh_bounded_retry_recovers_transient_failures(self):
        for error, reason in (
            (TimeoutError("private proxy details"), "TIMEOUT"),
            (URLError(ConnectionResetError("private proxy details")), "NETWORK"),
            (URLError(socket.gaierror(socket.EAI_AGAIN, "private proxy details")), "NETWORK"),
            *((clock_http_error(code), f"HTTP_{code}") for code in (500, 502, 503, 504)),
        ):
            requests = []
            with self.subTest(reason=reason), github_clock(failures=(error,), requests=requests), \
                    self.assertLogs("kmem-updater", level="INFO") as logs:
                updater.verify_host_clock(lambda: fixtures.FIXED_NOW)
            self.assertEqual(len(requests), 2)
            self.assertNotEqual(requests[0][0], requests[1][0])
            self.assertEqual([request[1] for request in requests], [8, 4])
            self.assertIn(reason, "\n".join(logs.output))
            self.assertIn("verified on retry", "\n".join(logs.output))
            self.assertNotIn("private proxy details", "\n".join(logs.output))

    def test_retry_disabled_for_throttling_tls_redirect_and_unvalidated_date(self):
        for options in (
            {"failures": (clock_http_error(429),)},
            {"failures": (clock_http_error(503, retry_after="15"),)},
            {"failures": (clock_http_error(502, Retry_After=""),)},
            {"failures": (clock_http_error(503, Age="1"),)},
            {"failures": (clock_http_error(511),)},
            {"failures": (clock_http_error(302),)},
            {"failures": (URLError(ssl.SSLCertVerificationError("private proxy details")),)},
            {"failures": (ssl.SSLEOFError("private proxy details"),)},
            {"failures": (URLError(socket.gaierror(socket.EAI_NONAME, "unknown proxy")),)},
            {"age": "1"},
            {"omit_date": True},
            {"duplicated_date": True},
            {"raw_date": "Wed, 01 Jan 2026 00:00:00 GMT"},
        ):
            requests = []
            with self.subTest(options=options), github_clock(requests=requests, **options), \
                    self.assertRaises(updater.GitSafetyError) as raised:
                updater.verify_host_clock(lambda: fixtures.FIXED_NOW)
            self.assertEqual(raised.exception.code, "HOST_CLOCK_UNVERIFIED")
            self.assertEqual(len(requests), 1)
            self.assertNotIn("private proxy", str(raised.exception))

    def test_recovery_cannot_bypass_skew_or_invalid_clock_headers(self):
        for skew, options, expected in (
            (31, {}, "HOST_CLOCK_SKEW"),
            (-31, {}, "HOST_CLOCK_SKEW"),
            (0, {"age": "13"}, "HOST_CLOCK_UNVERIFIED"),
        ):
            requests = []
            with self.subTest(skew=skew, options=options), github_clock(
                requests=requests, failures=(TimeoutError(),), **options,
            ), self.assertRaises(updater.GitSafetyError) as raised:
                updater.verify_host_clock(lambda: fixtures.FIXED_NOW + timedelta(seconds=skew))
            self.assertEqual(len(requests), 2)
            self.assertEqual(raised.exception.code, expected)

    def test_retry_uses_only_the_remaining_aggregate_budget(self):
        requests = []
        wall = iter(fixtures.FIXED_NOW + timedelta(seconds=offset) for offset in (0, 9, 12))
        with github_clock(requests=requests, failures=(TimeoutError(),)), mock.patch.object(
            updater.time, "monotonic", side_effect=(0, 9, 12),
        ):
            updater.verify_host_clock(lambda: next(wall))
        self.assertEqual([request[1] for request in requests], [8, 3])

    def test_persistent_or_overlong_retry_cannot_verify_time(self):
        for errors, max_elapsed in (((TimeoutError(), TimeoutError()), 12), ((TimeoutError(),), 13)):
            requests = []
            wall = iter(fixtures.FIXED_NOW + timedelta(seconds=offset) for offset in (0, 8, max_elapsed))
            with self.subTest(errors=errors), github_clock(requests=requests, failures=errors), mock.patch.object(
                updater.time, "monotonic", side_effect=(0, 8, max_elapsed),
            ), self.assertRaises(updater.GitSafetyError) as raised:
                updater.verify_host_clock(lambda: next(wall))
            self.assertEqual(raised.exception.code, "HOST_CLOCK_UNVERIFIED")
            self.assertEqual(len(requests), 2)

    def test_wall_movement_is_checked_after_a_failed_first_attempt_and_across_both(self):
        for wall_offsets, expected_attempts in (((0, 7), 1), ((0, 4, 8), 2)):
            requests = []
            wall = iter(fixtures.FIXED_NOW + timedelta(seconds=offset) for offset in wall_offsets)
            with self.subTest(wall_offsets=wall_offsets), github_clock(
                requests=requests, failures=(TimeoutError(),),
            ), mock.patch.object(updater.time, "monotonic", side_effect=(0, 2, 4)), \
                    self.assertRaises(updater.GitSafetyError) as raised:
                updater.verify_host_clock(lambda: next(wall))
            self.assertEqual(raised.exception.code, "HOST_CLOCK_CHANGED")
            self.assertEqual(len(requests), expected_attempts)


class HostClockMutationTests(fixtures.GitFixture):
    def setUp(self):
        super().setUp()
        # The mutation fixtures hold UTC still. Hold its elapsed-time partner
        # still as well so real Git runtime cannot look like a clock step.
        monotonic = mock.patch.object(updater.time, "monotonic", return_value=1000.0)
        monotonic.start()
        self.addCleanup(monotonic.stop)

    def coordinator(self, role="PRIMARY", *, hours=0, forced=False, offset=None):
        repo = updater.GitRepository(self.primary, fetch_attempts=1)
        return updater.UpdaterCoordinator(
            repo, role, self.runtime, force_failover=forced,
            now_fn=lambda: fixtures.FIXED_NOW + timedelta(hours=hours if offset is None else offset[0]),
        )

    def remote_sha(self):
        return fixtures.run_git(self.origin, "rev-parse", "main").stdout.strip()

    def test_bad_clock_blocks_primary_regular_backup_and_forced_backup(self):
        before = self.remote_sha()
        for role, forced, hours, method in (
            ("PRIMARY", False, -1, "run_once"),
            ("BACKUP", False, 1, "run_once"),
            ("BACKUP", True, 1, "acquire_lease"),
        ):
            with self.subTest(role=role, forced=forced), github_clock():
                c = self.coordinator(role, hours=hours, forced=forced)
                with self.assertRaises(updater.GitSafetyError) as raised:
                    getattr(c, method)()
                self.assertEqual(raised.exception.code, "HOST_CLOCK_SKEW")
                self.assertEqual(self.remote_sha(), before)

    def test_unavailable_time_blocks_status_only_publish(self):
        before = self.remote_sha()
        with github_clock(unavailable=True):
            c = self.coordinator()
            with self.assertRaises(updater.GitSafetyError) as raised:
                c.publish_code_sync_blocked(updater.GitSafetyError("DIRTY_WORKTREE", "test"))
            self.assertEqual(raised.exception.code, "HOST_CLOCK_UNVERIFIED")
        self.assertEqual(self.remote_sha(), before)

    def test_healthy_time_yields_weather_and_atomic_release(self):
        with github_clock():
            c = self.coordinator()
            self.assertEqual(c.run_once(), 0)
        status = c.repo.read_json("origin/main", updater.STATUS_FILE)
        lease = c.repo.read_json("origin/main", updater.LEASE_FILE)
        self.assertEqual(status["updateStatus"], "OK")
        self.assertEqual(lease["state"], "RELEASED")
        self.assertEqual(lease["releasedUtc"], status["heartbeatUtc"])

    def test_transient_post_generation_clock_failure_retries_then_publishes_with_original_lease(self):
        c = self.coordinator()
        with github_clock():
            c._verify_mutation_clock()
            owned = c.acquire_lease()
        self.assertIsNotNone(owned)
        requests = []
        try:
            with github_clock(requests=requests, failures=(TimeoutError(),)), self.assertLogs(
                "kmem-updater", level="INFO",
            ) as logs:
                self.assertTrue(c.publish_owned_cycle(owned, fixtures.FIXED_NOW))
        finally:
            owned.scratch.close()
        self.assertEqual(len(requests), 2)
        journal = "\n".join(logs.output)
        self.assertLess(journal.index("Generation completed"), journal.index("GitHub UTC first HEAD failed"))
        self.assertLess(journal.index("GitHub UTC check verified on retry"), journal.index("Generated update pushed"))
        status = c.repo.read_json("origin/main", updater.STATUS_FILE)
        lease = c.repo.read_json("origin/main", updater.LEASE_FILE)
        self.assertEqual(status["updateStatus"], "OK")
        self.assertEqual(lease["state"], "RELEASED")
        self.assertEqual(lease["leaseId"], owned.lease["leaseId"])
        self.assertTrue(c.repo.is_ancestor(owned.lease_sha, self.remote_sha()))

    def test_mid_generation_time_step_or_unavailable_does_not_publish(self):
        for reason in ("HOST_CLOCK_CHANGED", "HOST_CLOCK_UNVERIFIED"):
            with self.subTest(reason=reason):
                # Reset fixture to the remote tip after an expected open lease.
                c = self.coordinator()
                c.repo.sync()
                acquired = updater.active_lease("PRIMARY", self.remote_sha(), fixtures.FIXED_NOW)
                owned = updater.LeaseOwnership(acquired, self.remote_sha(), self.remote_sha(),
                                               c._new_scratch("origin/main"))
                before = self.remote_sha()
                c.clock_anchor = fixtures.FIXED_NOW, updater.time.monotonic()
                original = c._run_generator

                def generator(scratch):
                    result = original(scratch)
                    if reason == "HOST_CLOCK_CHANGED":
                        c.now_fn = lambda: fixtures.FIXED_NOW + timedelta(hours=1)
                    return result

                try:
                    with github_clock(unavailable=(reason == "HOST_CLOCK_UNVERIFIED")), mock.patch.object(
                        c, "_run_generator", side_effect=generator,
                    ), self.assertRaises(updater.GitSafetyError) as raised:
                        c.publish_owned_cycle(owned, fixtures.FIXED_NOW)
                    self.assertEqual(raised.exception.code, reason)
                    self.assertEqual(self.remote_sha(), before)
                finally:
                    owned.scratch.close()


if __name__ == "__main__":
    unittest.main()
