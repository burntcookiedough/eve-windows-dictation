"""Checks for safe hosted console diagnostics and the first-paste gate."""

import asyncio
import json
import os
import subprocess
import tempfile
import unittest
from contextlib import asynccontextmanager, nullcontext
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import AsyncMock, Mock, patch

from websockets.exceptions import ConnectionClosedError

from scripts.sim_acceptance import hosted, replay, score
from scripts.sim_acceptance.hosted import (
    FixtureUnavailable,
    fixture_reason,
    poll,
    smoke_delivery_issue,
)
from scripts.sim_acceptance.score import CANDIDATE, ORIGINAL_RETAINED_CANDIDATE

NEW_CANDIDATE_COMMIT = "a" * 40


class FixtureDiagnosticTests(unittest.IsolatedAsyncioTestCase):
    def test_app_ready_requires_paste_readiness(self):
        owner = {"pid": 123, "port": 456}
        state = {**owner, "status": "running", "engineStatus": {"status": "ready"}}
        self.assertFalse(hosted.app_ready(state, owner))
        self.assertFalse(hosted.app_ready({**state, "pasteReadiness": "ready",
                                           "engineStatus": {"status": "loading"}}, owner))

    async def test_startup_poll_reports_the_named_fixture(self):
        with self.assertRaises(FixtureUnavailable) as caught:
            await poll(None, bool, 0, failure="cdp-http-unreachable")
        self.assertEqual(fixture_reason(caught.exception), "cdp-http-unreachable")

    def test_arbitrary_exception_text_is_not_exposed(self):
        self.assertEqual(fixture_reason(FixtureUnavailable("untrusted text")), "unspecified-fixture")
        self.assertEqual(fixture_reason(OSError("untrusted text")), "OSError")

    def test_exported_helper_log_only_contains_allowlisted_startup_lines(self):
        ready = '[2026-11-29 03:00:06] INFO  [PasteHelper] Paste helper ready channel="paste" spawnToReadyMs=5350'
        failure = ('[2026-11-29 03:00:02] WARN  [PasteHelper] Paste helper failed during startup '
                   'channel="snapshot" reason="Paste helper exited"')
        diagnostic = ('[2026-11-29 03:00:02] WARN  [PasteHelper] Paste helper startup diagnostics '
                      'channel="snapshot" exitCode=1 diagnostic="tracker_start_timeout"')
        owner = diagnostic.replace('"snapshot"', '"paste"').replace('tracker_start_timeout', 'clipboard_owner_start_failed')
        obsolete = ('[2026-11-29 03:00:02] WARN  [PasteHelper] Paste helper startup diagnostics '
                    'channel="snapshot" exitCode=1 diagnostic="add_type_failed"')
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            (root / "warmup.out.log").write_text(f"{ready}\n{ready} extra=C:/private/example\n", encoding="utf-8")
            (root / "warmup.err.log").write_text(
                f"{failure}\n{diagnostic}\n{owner}\n{obsolete}\n{diagnostic} synthetic private text\n", encoding="utf-8",
            )
            (root / "Q01.out.log").write_text(f"{ready}\n", encoding="utf-8")

            hosted.write_helper_startup_log(root)
            result = (root / "paste-helper-startup.log").read_text(encoding="utf-8")

        self.assertEqual(result.splitlines(), [f"warmup {line}" for line in (failure, diagnostic, owner, ready)])

    def test_smoke_distinguishes_pre_dispatch_skip_and_native_editor_failure(self):
        skipped = {
            "failed": True, "insert_matches_final": False, "delivery": "paste_skipped",
            "paste_helper_request_observed": False,
        }
        self.assertEqual(smoke_delivery_issue(skipped, True), "warmup-paste-skipped-before-helper")
        self.assertEqual(smoke_delivery_issue(skipped, False), "warmup-native-editor-control-unobserved")
        skipped["paste_helper_request_observed"] = True
        self.assertEqual(smoke_delivery_issue(skipped, True), "warmup-editor-insertion-unobserved")

    async def test_every_candidate_requires_first_paste_in_smoke_and_full_runs(self):
        final = {"final_count": 1, "empty": False, "history_correct": True}
        skipped = {**final, "failed": True, "insertion_count": 0, "insert_matches_final": False,
                   "delivery": "paste_skipped", "paste_helper_request_observed": False}
        delivered = {**final, "failed": False, "insertion_count": 1, "insert_matches_final": True,
                     "clipboard_restored": True, "stop_to_insert_ms": 100}

        async def observe(_root, _install, _desktop, _clip, evidence, _output, label, control_key):
            evidence[control_key] = True
            return skipped if label == "warmup" else delivered

        observer = AsyncMock(side_effect=observe)
        for commit in (ORIGINAL_RETAINED_CANDIDATE["commit"], CANDIDATE["commit"]):
            for smoke in (True, False):
                with self.subTest(commit=commit, smoke=smoke):
                    observer.reset_mock()
                    capture = AsyncMock(return_value=({"output_observed": True}, {}))
                    with self.assertRaisesRegex(FixtureUnavailable, "warmup-paste-skipped-before-helper"):
                        await self.run_stub(smoke=smoke, candidate_commit=commit,
                                            warmup=observer, capture=capture)
                    observer.assert_awaited_once()
                    capture.assert_not_awaited()

    async def test_new_smoke_accepts_the_first_insertion(self):
        delivered = {"final_count": 1, "empty": False, "history_correct": True, "failed": False,
                     "insertion_count": 1, "insert_matches_final": True, "clipboard_restored": True,
                     "stop_to_insert_ms": 100}

        async def observe(_root, _install, _desktop, _clip, evidence, _output, _label, control_key):
            evidence[control_key] = True
            return delivered

        observer = AsyncMock(side_effect=observe)
        evidence = await self.run_stub(smoke=True, candidate_commit=NEW_CANDIDATE_COMMIT, warmup=observer)
        observer.assert_awaited_once()
        self.assertEqual(evidence["candidate"]["commit"], NEW_CANDIDATE_COMMIT)
        self.assertEqual(evidence["warmup"], delivered)
        self.assertNotIn("smoke_retry", evidence)

    async def test_accuracy_uses_first_final_when_editor_and_later_final_differ(self):
        clip = {"id": "Q01", "mode": "quick", "sha256": "0" * 64, "duration_s": 0,
                "reference": "Alice Jones arrived", "entities": []}
        main = SimpleNamespace(eval=AsyncMock(return_value={
            "finals": ["Alice Jones arrived", "Wrong second final"],
            "editorDuringSpeech": 0, "delivery": None,
        }))
        editor = {"keys": [], "insertions": [1, 2], "text": "Alice Jones arrived twice",
                  "clipboard_restored": True, "clipboard_matches_final": False}
        desktop = SimpleNamespace(send=AsyncMock(side_effect=[None, 0, 1, editor]))
        with (patch.object(hosted, "history", AsyncMock(return_value={})),
              patch.object(hosted, "poll", AsyncMock()),
              patch.object(hosted.asyncio, "sleep", AsyncMock()),
              patch.object(hosted, "read_perf", return_value=[]),
              patch.object(hosted, "detect_paste_diagnostics", return_value={})):
            record, _ = await hosted.capture(main, SimpleNamespace(pid=os.getpid()), desktop,
                                             Path("trial.out.log"), clip, use_trace=False)
        self.assertEqual(record["word_errors"], 0)
        self.assertEqual(record["final_count"], 2)
        self.assertEqual(record["insertion_count"], 2)
        self.assertFalse(record["insert_matches_final"])

    async def test_long_capture_stops_rss_sampler_before_synchronous_scoring(self):
        clip = {"id": "L01", "mode": "long", "sha256": "0" * 64, "duration_s": 1800,
                "reference": "Alice arrived", "entities": [], "chunks": []}
        clock = [0.0]

        def fake_proc(pid, rss_bytes):
            return SimpleNamespace(
                pid=pid, is_running=lambda: True, create_time=lambda: 1.0,
                oneshot=nullcontext,
                cpu_times=lambda: SimpleNamespace(user=0.0, system=0.0),
                memory_info=lambda: SimpleNamespace(rss=rss_bytes),
            )

        app = fake_proc(1, 300 * 1024 * 1024)
        server = fake_proc(2, 512 * 1024 * 1024)
        with (patch.object(replay.psutil, "Process", side_effect={1: app, 2: server}.__getitem__),
              patch.object(replay.psutil, "_ppid_map", return_value={2: 1}),
              patch.object(hosted.time, "perf_counter", side_effect=lambda: clock[0]),
              patch.object(replay.time, "perf_counter", side_effect=lambda: clock[0])):
            sampler = replay.ProcessSamples(1, server_identity=(2, 1.0))

            async def fake_sleep(seconds):
                if seconds == 1800:
                    for second in range(1, 1800):
                        clock[0] = 0.1 + second
                        sampler.sample()
                    clock[0] = 1800.1
                    sampler.sample()
                elif seconds == 1:
                    clock[0] += 1.0
                    sampler.sample()

            def stalling_trial_record(c, hyp, **fields):
                clock[0] += 2.0
                return score.trial_record(c, hyp, **fields)

            audit = SimpleNamespace(observe=Mock(side_effect=lambda *_args: clock.__setitem__(0, clock[0] + 2.0)))
            main = SimpleNamespace(eval=AsyncMock(side_effect=[
                {"recording": {"state": "listening"}},
                {"recording": {"state": "idle"}},
                {"finals": ["Alice arrived"], "editorDuringSpeech": 0, "delivery": "pasted"},
            ]))
            editor = {
                "keys": [("long", 0.05), ("long", 1800.15)],
                "insertions": [1801.0],
                "text": "Alice arrived",
                "clipboard_restored": True,
                "clipboard_matches_final": False,
            }
            desktop = SimpleNamespace(send=AsyncMock(side_effect=[None, 0.0, 1800.1, editor]))

            with (patch.object(hosted, "ProcessSamples", return_value=sampler),
                  patch.object(hosted, "history", AsyncMock(return_value={})),
                  patch.object(hosted.asyncio, "sleep", side_effect=fake_sleep),
                  patch.object(hosted, "read_perf", return_value=[]),
                  patch.object(hosted, "detect_paste_diagnostics", return_value={}),
                  patch.object(hosted, "trial_record", side_effect=stalling_trial_record)):
                _record, resources = await hosted.capture(
                    main, SimpleNamespace(pid=1), desktop, Path("trial.out.log"),
                    clip, use_trace=False, audit=audit, server_identity=(2, 1.0),
                )

        self.assertTrue(resources["long_rss_window_covered"])
        self.assertEqual(resources["long_window_sample_count"], resources["long_sample_count"])
        self.assertLessEqual(resources["long_rss_window"]["end_gap_s"], 2.0)
        gates = {row[1]: row for row in score.assess("far-quiet", {"resources": resources})}
        self.assertEqual(gates["Long peak RSS"][4], "PASS")
        self.assertEqual(gates["Long RSS growth, minute 5 → 30"][4], "PASS")

    async def test_capture_reports_only_the_correlated_allowlisted_pre_dispatch_reason(self):
        clip = {"id": "Q01", "mode": "quick", "sha256": "0" * 64, "duration_s": 0,
                "reference": "Alice arrived", "entities": []}
        main = SimpleNamespace(eval=AsyncMock(return_value={
            "finals": ["Alice arrived"], "editorDuringSpeech": 0, "delivery": "paste_skipped",
        }))
        editor = {"keys": [], "insertions": [], "text": "",
                  "clipboard_restored": True, "clipboard_matches_final": False}
        ready = {"correlationId": "warmup", "status": "open"}
        decoy = {"correlationId": "other", "status": "complete", "pastePreDispatchReason": "helper_busy"}
        for fields, expected in (
            ({"pastePreDispatchReason": "rpc_timeout"}, "rpc_timeout"),
            ({"pastePreDispatchReason": "focus_changed"}, "focus_changed"),
            ({"pastePreDispatchReason": "unsafe diagnostic text"}, None),
            ({"pastePreDispatchReason": {"handle": 12345}}, None),
            ({}, None),
        ):
            with self.subTest(fields=fields):
                completed = {**ready, "status": "complete", "main": {}, **fields}
                desktop = SimpleNamespace(send=AsyncMock(side_effect=[None, 0, 1, editor]))
                with (patch.object(hosted, "history", AsyncMock(return_value={})),
                      patch.object(hosted, "poll", AsyncMock(side_effect=[ready, None])),
                      patch.object(hosted.asyncio, "sleep", AsyncMock()),
                      patch.object(hosted, "read_perf", return_value=[ready, completed, decoy]),
                      patch.object(hosted, "detect_paste_diagnostics", return_value={})):
                    record, _ = await hosted.capture(main, SimpleNamespace(pid=os.getpid()), desktop,
                                                     Path("trial.out.log"), clip, app_ready_at=-0.35)
                self.assertEqual(record["paste_pre_dispatch_reason"], expected)
                self.assertFalse(record["paste_helper_request_observed"])
                self.assertAlmostEqual(record["app_ready_to_first_hotkey_ms"], 350)

    def test_app_ready_waits_for_settled_auto_paste(self):
        owner = {"pid": 10, "port": 20}
        base = {"status": "running", "pid": 10, "port": 20, "engineStatus": {"status": "ready"}}
        for readiness, expected in (("warming", False), (None, False), ("ready", True),
                                    ("degraded", True), ("off", True), ("unknown", False)):
            with self.subTest(readiness=readiness):
                self.assertEqual(hosted.app_ready({**base, "pasteReadiness": readiness}, owner), expected)
        self.assertFalse(hosted.app_ready({**base, "pasteReadiness": "ready", "pid": 11}, owner))

    async def test_runtime_warmup_error_stops_the_run(self):
        capture = AsyncMock()
        with self.assertRaisesRegex(RuntimeError, "synthetic warmup error"):
            await self.run_stub(RuntimeError("synthetic warmup error"), capture=capture)
        capture.assert_not_awaited()

    async def test_desktop_timeout_ignores_late_reply_before_next_reset(self):
        responses = asyncio.StreamReader()
        commands = []

        def write(payload):
            command = json.loads(payload)
            commands.append(command)
            if command["action"] == "reset":
                responses.feed_data(b'{"id": 1, "result": {"stale": true}}\n')
                responses.feed_data(b'{"id": 2, "result": true}\n')
            if command["action"] == "key":
                responses.feed_data(b'{"id": 3, "result": 123.5}\n')

        process = SimpleNamespace(returncode=None, stdout=responses,
                                  stdin=SimpleNamespace(write=write, drain=AsyncMock()))
        desktop = hosted.Desktop(process)
        with (patch.object(hosted, "DESKTOP_COMMAND_TIMEOUT_S", 0),
              self.assertRaisesRegex(FixtureUnavailable, "desktop-command-timeout")):
            await desktop.send("read")
        self.assertIs(await desktop.send("reset"), True)
        self.assertEqual(await desktop.send("key", mode="quick"), 123.5)
        self.assertEqual([command["id"] for command in commands], [1, 2, 3])

    async def test_download_interrupt_requires_partial_download_phase(self):
        @asynccontextmanager
        async def app_session(*args, **kwargs):
            yield (None, None, {"port": 123}, None, None)

        def health(phase, received):
            return {"model_download": {"phase": phase, "downloaded_bytes": received, "total_bytes": 100}}

        with (patch.object(hosted, "app_session", app_session),
              patch.object(hosted, "http", AsyncMock(side_effect=[
                  health("loading", 10), health("downloading", 100), health("downloading", 25),
              ])),
              patch.object(hosted, "kill_managed_server") as kill,
              patch.object(hosted.asyncio, "sleep", AsyncMock())):
            self.assertEqual(await hosted.interrupt_download(None, None, None), 25)
        kill.assert_called_once()

    def test_immediate_stop_requires_observed_editor_key_and_app_stop_within_guard(self):
        marks = {"hotkeyAt": 1000, "stopRequestedAt": 1280}
        release = [("quick-release", 10.27)]
        trace = {"hotkeyToStopAcceptedMs": 279, "main": marks}
        observed = hosted.observe_immediate_stop(10, 10.25, release, trace)
        self.assertTrue(observed["stop_in_window"])
        self.assertEqual(observed["app_stop_elapsed_ms"], 279)
        self.assertTrue(hosted.observe_immediate_stop(10, 10.25, release, {"main": marks})["stop_in_window"])
        for stopped, keys, timing in (
            (None, release, trace),
            (10.25, [("quick", 10.27)], trace),
            (10.25, release, {}),
            (10.25, release, {**trace, "hotkeyToStopAcceptedMs": None}),
            (10.25, release, {**trace, "hotkeyToStopAcceptedMs": 400}),
        ):
            with self.subTest(stopped=stopped, keys=keys, timing=timing):
                self.assertFalse(hosted.observe_immediate_stop(10, stopped, keys, timing)["stop_in_window"])

    async def test_app_close_reports_graceful_exit_and_forced_timeout(self):
        browser = SimpleNamespace(send=AsyncMock(), close=AsyncMock())
        for wait, expected in ((Mock(return_value=0), "graceful"),
                               (Mock(side_effect=subprocess.TimeoutExpired("app", 12)), "forced-after-timeout")):
            process = SimpleNamespace(poll=Mock(return_value=None), wait=wait)
            with patch.object(hosted, "stop_owned_tree") as force_stop:
                facts = await hosted.close_app(process, browser)
            self.assertEqual(facts, {"exit_path": expected, "close_request_sent": True})
            self.assertEqual(force_stop.call_count, int(expected == "forced-after-timeout"))

    def test_cancellation_accepts_one_saved_final_and_preserves_settled_history(self):
        before = {"settled": "settled hash"}
        one_final = {**before, "new": "final hash"}
        for after, finalizing, accepted, saved in (
            (before, True, True, False),
            (before, False, True, False),
            (one_final, True, True, True),
            (one_final, False, False, False),
            ({**one_final, "duplicate": "final hash"}, True, False, False),
            ({"settled": "changed hash", "new": "final hash"}, True, False, True),
            ({}, True, False, False),
        ):
            with self.subTest(after=after, finalizing=finalizing):
                facts = hosted.observe_cancellation_history(before, after, finalizing=finalizing)
                self.assertEqual(facts["history_consistent"], accepted)
                self.assertEqual(facts["final_saved_before_quit"], saved)

    async def test_measured_cdp_disconnect_records_gap_and_continues(self):
        recovered = {"id": "Q02", "output_observed": True}
        capture = AsyncMock(side_effect=[ConnectionClosedError(None, None), (recovered, {})])
        result = await self.run_stub(capture=capture)
        first, second = result["trials"]
        self.assertEqual(first["id"], "Q01")
        self.assertEqual(first["fixture_gap"], "cdp-connection-closed")
        self.assertFalse(first["output_observed"])
        self.assertNotIn("word_errors", first)
        self.assertEqual(second, recovered)

    async def run_stub(self, warmup_error=None, *, capture=None, warmup=None,
                       smoke=False, candidate_commit=CANDIDATE["commit"]):
        @asynccontextmanager
        async def app_session(*args, **kwargs):
            yield (None, None, {"pid": 1, "identity": (1, 10.0)}, None, None)

        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp) / "scratch"
            root.mkdir()
            manifest = root / "manifest.json"
            manifest.write_text("{}", encoding="utf-8")
            args = SimpleNamespace(root=root, install=root / "install", manifest=manifest,
                                   candidate={**CANDIDATE, "commit": candidate_commit}, config="far-quiet",
                                   smoke=smoke, entity_audit=None,
                                   output=root / "evidence.json")
            clips = [{"id": clip_id, "mode": "quick", "duration_s": 8,
                      "reference": "Alice arrived", "entities": [], "sha256": "0" * 64}
                     for clip_id in ("Q01", "Q02")]
            if warmup is None:
                async def delivered(_root, _install, _desktop, _clip, evidence, _output, _label, control_key):
                    if warmup_error is not None:
                        raise warmup_error
                    evidence[control_key] = True
                    return {"final_count": 1, "empty": False, "history_correct": True, "failed": False,
                            "insertion_count": 1, "insert_matches_final": True, "clipboard_restored": True,
                            "stop_to_insert_ms": 100}

                warmup = delivered
            editor_process = SimpleNamespace(returncode=0, wait=AsyncMock())
            with (patch.dict(os.environ, {"RUNNER_TEMP": temp, "GITHUB_SHA": "0" * 40,
                                          "GITHUB_RUN_ID": "123"}),
                  patch.object(hosted, "load_clips", return_value=clips),
                  patch.object(hosted.asyncio, "create_subprocess_exec",
                               AsyncMock(return_value=editor_process)),
                  patch.object(hosted, "observe_warmup", warmup),
                  patch.object(hosted, "app_session", app_session),
                  patch.object(hosted, "capture", capture or AsyncMock())):
                await hosted.run(args)
            return json.loads(args.output.read_text(encoding="utf-8"))
