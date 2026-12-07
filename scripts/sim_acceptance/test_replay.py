"""Synthetic coverage and transport regressions for replay without a server."""

import asyncio
import json
import os
import subprocess
import sys
import tempfile
import unittest
import wave
from contextlib import contextmanager, nullcontext
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import AsyncMock, Mock, patch

import psutil
from websockets.exceptions import ConnectionClosedError

from scripts.sim_acceptance import hosted, replay, score
from scripts.sim_acceptance.owned_process import launch_owned_process

NEW_CANDIDATE = {"run_id": "45880000001", "artifact_id": "15110000002",
                 "commit": "ab" * 20, "manifest_sha256": "cd" * 32}


def sample_process(pid, rss, *, created=1.0):
    process = Mock(pid=pid, rss=rss)
    process.oneshot.side_effect = nullcontext
    process.is_running.return_value = True
    process.create_time.return_value = created
    process.cpu_times.return_value = SimpleNamespace(user=0, system=0)
    process.memory_info.side_effect = lambda: SimpleNamespace(rss=process.rss)
    return process


class ReplayTests(unittest.IsolatedAsyncioTestCase):
    def test_sentence_pair_gate_detects_a_missing_or_repeated_tail(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            output = root / "report.json"
            first_text = "the first sentence has several distinct words"
            tail_text = "another paragraph follows"
            clips = []
            for index, reference in enumerate((first_text, tail_text), 1):
                audio = root / f"Q{index:02}.wav"
                with wave.open(str(audio), "wb") as output_wav:
                    output_wav.setparams((1, 2, 16000, 0, "NONE", "not compressed"))
                    output_wav.writeframes(bytes((index, 0)))
                clips.append({"id": audio.stem, "mode": "quick", "audio": audio, "duration_s": 8,
                              "reference": reference})

            health = {"status": "healthy", "engine": {"status": "ready", "info": {"model": "small"}},
                      "runtime": {"effective_device": "cpu"}}
            argv = ["replay.py", "--sentence-pairs", "1234", "--manifest", str(root / "manifest.json"),
                    "--output", str(output)]
            for hypothesis, dropped, doubled in (
                (f"{first_text} {tail_text}", 0, 0),
                (first_text, 2, 0),
                (f"{first_text} {tail_text} {tail_text}", 0, 2),
            ):
                async def replay_clip(url, clip, *, hypothesis=hypothesis, **_options):
                    self.assertEqual(url, "ws://127.0.0.1:1234/transcribe")
                    with wave.open(str(clip["audio"]), "rb") as audio:
                        pcm = audio.readframes(audio.getnframes())
                    self.assertIn(pcm, (b"\x01\x00\x02\x00", b"\x02\x00\x01\x00"))
                    text = hypothesis if pcm[0] == 1 else f"{tail_text} {first_text}"
                    return {"text": text, "outcome": "success"}

                with (self.subTest(hypothesis=hypothesis), patch("sys.argv", argv),
                      patch.object(replay, "get_json", return_value=health),
                      patch.object(replay, "load_clips", return_value=clips),
                      patch.object(replay, "replay_trial", side_effect=replay_clip)):
                    self.assertEqual(replay.main(), int(bool(dropped or doubled)))
                    self.assertEqual(json.loads(output.read_text(encoding="utf-8"))["summary"],
                                     {"pairs": 4, "dropped": dropped, "doubled": doubled, "failed": 0})

    def test_sentence_pair_gate_preserves_evidence_when_replay_raises(self):
        health = {"status": "healthy", "engine": {"status": "ready", "info": {"model": "small"}},
                  "runtime": {"effective_device": "cpu"}}
        clips = [
            {"id": "Q01", "mode": "quick", "duration_s": 8, "reference": "several words spoken first"},
            {"id": "Q02", "mode": "quick", "duration_s": 8, "reference": "then another sentence"},
        ]
        complete = {"text": "several words spoken first then another sentence", "outcome": "success"}
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            output = root / "report.json"
            argv = ["replay.py", "--sentence-pairs", "1234", "--manifest", str(root / "manifest.json"),
                    "--output", str(output)]
            for error in (TimeoutError(), ConnectionClosedError(None, None)):
                output.write_text('{"summary": {"failed": 0}}', encoding="utf-8")
                error_name = type(error).__name__
                with (self.subTest(error=error_name), patch("sys.argv", argv),
                      patch.object(replay, "get_json", return_value=health),
                      patch.object(replay, "load_clips", return_value=clips),
                      patch.object(replay, "write_sentence_pair"),
                      patch.object(replay, "replay_trial", side_effect=[complete, error])):
                    self.assertEqual(replay.main(), 1)
                    self.assertEqual(json.loads(output.read_text(encoding="utf-8")), {
                        "summary": {"pairs": 2, "dropped": 0, "doubled": 0, "failed": 1},
                        "trials": [
                            {"id": "close-quiet-Q01+Q02", "dropped": 0, "doubled": False, "finalized": True},
                            {"id": "close-quiet-Q02+Q01", "dropped": 0, "doubled": False, "finalized": False,
                             "fixture_gap": error_name},
                        ],
                    })

    def test_replay_cli_selects_explicit_or_legacy_candidate(self):
        argv = ["replay.py", "--source", "candidate", "--manifest", "manifest.json", "--output", "evidence.json"]
        pins = [NEW_CANDIDATE["run_id"], NEW_CANDIDATE["artifact_id"],
                NEW_CANDIDATE["commit"].upper(), NEW_CANDIDATE["manifest_sha256"].upper()]
        for options, candidate in ((["--pid-file", "server.pid"], None), (["--candidate", *pins], NEW_CANDIDATE)):
            with (self.subTest(candidate=candidate), patch("sys.argv", argv + options),
                  patch.object(replay, "run_gpu", AsyncMock()) as run):
                replay.main()
                self.assertEqual(run.await_args.kwargs["candidate"], candidate)
        with (patch("sys.argv", argv + ["--pid-file", "foreign.pid", "--candidate", *pins]),
              patch.object(replay, "run_gpu", AsyncMock()) as run,
              self.assertRaises(SystemExit)):
            replay.main()
        run.assert_not_awaited()

    async def test_candidate_stamp_requires_a_live_launched_child(self):
        for scenario in ("completed", "foreign PID", "child exit"):
            with self.subTest(scenario=scenario), tempfile.TemporaryDirectory() as temp:
                # Resolve so 8.3 short TEMP paths (RUNNER~1 on hosted runners) match replay's resolved paths.
                root = Path(temp).resolve()
                args = SimpleNamespace(source=root / "candidate", pid_file=None, manifest=root / "manifest.json",
                                       output=root / "evidence.json", entity_audit=root / "audit.json")
                app = args.source / "app"
                app.mkdir(parents=True)
                (app / "package.json").write_text('{"version": "0.9.0-beta.3"}', encoding="utf-8")
                server = args.source / "server"
                python = server / (".venv/Scripts/python.exe" if os.name == "nt" else ".venv/bin/python")
                python.parent.mkdir(parents=True)
                python.touch()
                entry_point = server / "src/main.py"
                entry_point.parent.mkdir()
                entry_point.touch()
                launcher = Mock(pid=123)
                launcher.poll.return_value = None
                process = Mock(pid=124)
                process.is_running.return_value = True
                launcher.children.return_value = [process]

                closed = Mock()

                @contextmanager
                def launch(command, *, cwd, env, **_options):
                    self.assertEqual(command, [str(python), "-B", str(entry_point)])
                    self.assertEqual(cwd, server)
                    self.assertEqual((env["MURMUR_HOST"], env["MURMUR_PORT"]), ("127.0.0.1", "0"))
                    pid_file = Path(env["MURMUR_PID_FILE"])
                    self.assertFalse(pid_file.exists())
                    pid = 456 if scenario == "foreign PID" else process.pid
                    pid_file.write_text(json.dumps({"pid": pid, "port": 789}), encoding="utf-8")
                    try:
                        yield launcher
                    finally:
                        closed()

                async def replay_clips(port, owned, clips, result, path, audit):
                    self.assertEqual(port, 789)
                    self.assertIs(owned, process)
                    self.assertEqual(result["candidate"], NEW_CANDIDATE)
                    self.assertNotEqual(path, args.output)
                    score.write_evidence(audit.path, audit.snapshot)
                    if scenario == "child exit":
                        process.is_running.return_value = False
                        await asyncio.Future()

                with (patch.object(replay.subprocess, "check_output",
                                   side_effect=[str(args.source), NEW_CANDIDATE["commit"], "",
                                                "NVIDIA GeForce RTX 3060 Laptop GPU"]),
                      patch.object(replay, "launch_owned_process", side_effect=launch) as start,
                      patch.object(replay, "has_loopback_listener", return_value=True) as listener,
                      patch.object(replay, "wait_health", AsyncMock(return_value={"runtime": {}})) as health,
                      patch.object(replay, "load_clips", return_value=[]),
                      patch.object(replay, "run_replay", AsyncMock(side_effect=replay_clips)) as run):
                    if scenario == "foreign PID":
                        with self.assertRaisesRegex(ValueError, "does not own"):
                            await replay.run_gpu(args, candidate=NEW_CANDIDATE)
                        listener.assert_not_called()
                        run.assert_not_awaited()
                    elif scenario == "child exit":
                        with self.assertRaisesRegex(RuntimeError, "exited during replay"):
                            await asyncio.wait_for(replay.run_gpu(args, candidate=NEW_CANDIDATE), timeout=3)
                        run.assert_awaited_once()
                    else:
                        await replay.run_gpu(args, candidate=NEW_CANDIDATE)
                        health.assert_awaited_once_with(789, "cuda", "large-v3-turbo", 1800,
                                                       expected_version="0.9.0-beta.3")
                        evidence = json.loads(args.output.read_text(encoding="utf-8"))
                        audit = json.loads(args.entity_audit.read_text(encoding="utf-8"))
                        self.assertEqual(evidence["candidate"], NEW_CANDIDATE)
                        self.assertEqual(audit["candidate"], NEW_CANDIDATE)
                        report, _ = score.render([evidence], None, None, expected_candidate=NEW_CANDIDATE)
                        self.assertIn(NEW_CANDIDATE["commit"], report)
                    start.assert_called_once()
                    closed.assert_called_once()
                if scenario != "completed":
                    self.assertFalse(args.output.exists())
                    self.assertFalse(args.entity_audit.exists())

    def test_gpu_owner_rejects_mismatched_or_dirty_candidate_source(self):
        args = SimpleNamespace(source=Path("candidate"))
        for head, status in ((NEW_CANDIDATE["commit"], ""), (score.ORIGINAL_RETAINED_CANDIDATE["commit"], " M source.py")):
            with (self.subTest(head=head, dirty=bool(status)),
                  patch.object(replay.subprocess, "check_output", side_effect=[str(args.source.resolve()), head, status]),
                  self.assertRaisesRegex(ValueError, "clean verified candidate source commit")):
                replay.gpu_owner(args)

    def test_candidate_git_checks_ignore_inherited_foreign_repository(self):
        env = {key: value for key, value in os.environ.items() if not key.upper().startswith("GIT_")}

        def checkout(root, text):
            root.mkdir()
            (root / "main.py").write_text(text, encoding="utf-8")
            def git(*args):
                return subprocess.check_output(["git", "-C", root, *args], env=env, text=True).strip()
            git("init", "--quiet")
            git("add", "main.py")
            git("-c", "user.name=Replay fixture", "-c", "user.email=fixture@example.invalid",
                "-c", "commit.gpgsign=false", "commit", "--quiet", "-m", "Fixture")
            return git("rev-parse", "HEAD")

        with tempfile.TemporaryDirectory() as temp:
            source = Path(temp) / "candidate"
            foreign = Path(temp) / "foreign"
            expected = checkout(source, "# candidate\n")
            other = checkout(foreign, "# other\n")
            with patch.dict(os.environ, {"GIT_DIR": str(foreign / ".git"), "GIT_WORK_TREE": str(foreign)}):
                replay.verify_candidate_source(source, expected)
                with self.assertRaisesRegex(ValueError, "clean verified candidate source commit"):
                    replay.verify_candidate_source(source, other)
                (source / "main.py").write_text("# changed\n", encoding="utf-8")
                with self.assertRaisesRegex(ValueError, "clean verified candidate source commit"):
                    replay.verify_candidate_source(source, expected)

    def test_candidate_source_rejects_an_ignored_nested_server_copy(self):
        env = {key: value for key, value in os.environ.items() if not key.upper().startswith("GIT_")}
        with tempfile.TemporaryDirectory() as temp:
            source = Path(temp)

            def git(*args):
                return subprocess.check_output(["git", "-C", source, *args], env=env, text=True).strip()

            git("init", "--quiet")
            (source / ".gitignore").write_text("nested/\n", encoding="utf-8")
            git("add", ".gitignore")
            git("-c", "user.name=Replay fixture", "-c", "user.email=fixture@example.invalid",
                "-c", "commit.gpgsign=false", "commit", "--quiet", "-m", "Fixture")
            nested = source / "nested"
            entry_point = nested / "server/src/main.py"
            entry_point.parent.mkdir(parents=True)
            entry_point.write_text("# ignored server copy\n", encoding="utf-8")
            self.assertEqual(git("status", "--porcelain"), "")
            commit = git("rev-parse", "HEAD")
            replay.verify_candidate_source(source, commit)
            with self.assertRaisesRegex(ValueError, "candidate Git worktree root"):
                replay.verify_candidate_source(nested, commit)

    def test_candidate_source_accepts_a_non_ascii_root_under_a_legacy_code_page(self):
        env = {key: value for key, value in os.environ.items() if not key.upper().startswith("GIT_")}
        with tempfile.TemporaryDirectory() as temp:
            source = Path(temp) / "Évé candidate ü"
            source.mkdir()

            def git(*args):
                return subprocess.check_output(["git", "-C", source, *args], env=env, encoding="utf-8").strip()

            git("init", "--quiet")
            (source / "main.py").write_text("# candidate\n", encoding="utf-8")
            git("add", "main.py")
            git("-c", "user.name=Replay fixture", "-c", "user.email=fixture@example.invalid",
                "-c", "commit.gpgsign=false", "commit", "--quiet", "-m", "Fixture")
            commit = git("rev-parse", "HEAD")
            real_check_output = subprocess.check_output

            def cp1252_default(command, **kwargs):
                # Simulate text=True decoding with a CP1252 locale.
                if kwargs.pop("text", False):
                    return real_check_output(command, **kwargs).decode("cp1252", errors="replace")
                return real_check_output(command, **kwargs)

            with patch.object(replay.subprocess, "check_output", side_effect=cp1252_default):
                replay.verify_candidate_source(source, commit)

    def test_owned_process_cleanup_stops_child_after_launcher_exits(self):
        command = [sys.executable, "-c",
                   "import subprocess, sys; "
                   "child = subprocess.Popen([sys.executable, '-c', 'import time; time.sleep(60)']); "
                   "print(child.pid, flush=True)"]
        with tempfile.TemporaryDirectory() as temp:
            log = Path(temp) / "launcher.log"
            child = None
            try:
                with log.open("wb") as out, launch_owned_process(command, cwd=temp, env=os.environ.copy(), stdout=out) as launcher:
                    self.assertEqual(launcher.wait(timeout=10), 0)
                    child = psutil.Process(int(log.read_text(encoding="utf-8").strip()))
                    self.assertTrue(child.is_running())
                if os.name == "nt":
                    child.wait(timeout=10)
                    self.assertFalse(child.is_running())
                else:
                    # An orphan may remain as a zombie until its new parent reaps it.
                    deadline = replay.time.monotonic() + 10
                    while child.is_running() and child.status() != psutil.STATUS_ZOMBIE:
                        self.assertLess(replay.time.monotonic(), deadline)
                        replay.time.sleep(.05)
            finally:
                if child is not None and child.is_running():
                    try:
                        child.kill()
                    except psutil.NoSuchProcess:
                        pass

    @unittest.skipUnless(os.name == "nt", "Windows Job Object launch boundary")
    def test_owned_launcher_dies_if_parent_exits_at_creation_boundary(self):
        parent_code = """
import os
from pathlib import Path
import sys
from unittest.mock import patch
from scripts.sim_acceptance import owned_process

root = Path(sys.argv[1])

def interrupt_after_creation(create):
    def launch(*args, **kwargs):
        child = create(*args, **kwargs)
        (root / "child.pid").write_text(str(child.pid), encoding="ascii")
        os._exit(73)
    return launch

# Kill before the launch context can touch the returned PID or run a finally.
if hasattr(owned_process, "create_windows_process"):
    original = owned_process.create_windows_process
    boundary = patch.object(owned_process, "create_windows_process", interrupt_after_creation(original))
else:
    original = owned_process.psutil.Popen
    boundary = patch.object(owned_process.psutil, "Popen", interrupt_after_creation(original))
with boundary, (root / "launcher.log").open("wb") as out:
    command = [sys.executable, "-c", "import time; time.sleep(60)"]
    with owned_process.launch_owned_process(command, cwd=root, env=os.environ.copy(), stdout=out):
        raise AssertionError("launch was not interrupted")
"""
        with tempfile.TemporaryDirectory() as temp:
            result = subprocess.run([sys.executable, "-c", parent_code, temp],
                                    capture_output=True, text=True, timeout=15)
            self.assertEqual(result.returncode, 73, result.stderr)
            pid = int((Path(temp) / "child.pid").read_text(encoding="ascii"))
            try:
                child = psutil.Process(pid)
            except psutil.NoSuchProcess:
                return  # The job was already drained.
            try:
                child.wait(timeout=3)
            except psutil.TimeoutExpired:
                child.kill()
                child.wait(timeout=5)
                self.fail("The launcher survived hard parent exit at process creation")

    def test_gpu_owner_rejects_entry_points_outside_the_candidate_checkout(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            source = root / "candidate"
            entry_point = source / "server/src/main.py"
            outside = root / "other-checkout/server/src/main.py"
            for path in (entry_point, outside):
                path.parent.mkdir(parents=True)
                path.write_text("# synthetic fixture\n", encoding="utf-8")
            pid_file = root / "server.pid"
            pid_file.write_text(json.dumps({"pid": 123, "port": 456}), encoding="utf-8")
            args = SimpleNamespace(source=source, pid_file=pid_file)
            process = Mock()
            process.cwd.return_value = str(source / "server")
            process.exe.return_value = "python.exe"
            for command in (["python", str(outside)], ["python", str(outside), str(entry_point)],
                            ["python", "-m", "src.main", str(entry_point)]):
                with (self.subTest(command=command),
                      patch.object(replay.subprocess, "check_output",
                                   side_effect=[str(source), score.ORIGINAL_RETAINED_CANDIDATE["commit"], ""]),
                      patch.object(replay.psutil, "Process", return_value=process),
                      patch.object(replay, "has_loopback_listener") as listener):
                    process.cmdline.return_value = command
                    with self.assertRaisesRegex(ValueError, "does not launch the candidate entry point"):
                        replay.gpu_owner(args)
                    listener.assert_not_called()

    async def test_warmup_timeout_still_attempts_each_clip(self):
        clips = [{"id": clip_id, "mode": "quick", "duration_s": 8,
                  "reference": "Alice arrived", "entities": [], "sha256": "0" * 64}
                 for clip_id in ("Q01", "Q02")]
        completed = {"outcome": "success", "text": "Alice arrived", "stop_to_final_text_ms": 12}
        with tempfile.TemporaryDirectory() as temp:
            path = Path(temp) / "evidence.json"
            observations = AsyncMock(side_effect=[TimeoutError(), TimeoutError(), completed])
            with (patch.object(replay, "replay_trial", observations),
                  patch.object(replay, "has_loopback_listener", return_value=True),
                  patch.object(replay.asyncio, "sleep", AsyncMock())):
                await replay.run_replay(123, psutil.Process(), clips, {"resources": {}, "trials": []}, path)
            snapshot = json.loads(path.read_text(encoding="utf-8"))
        self.assertEqual(snapshot["warmup_fixture_gap"], "TimeoutError")
        first, second = snapshot["trials"]
        self.assertFalse(first["output_observed"])
        self.assertNotIn("word_errors", first)
        self.assertEqual(second["word_errors"], 0)
        self.assertTrue(all(call.kwargs["connect"].keywords == {"proxy": None}
                            for call in observations.await_args_list))

    async def test_warmup_disconnect_with_no_owned_listener_leaves_clips_unattempted(self):
        with tempfile.TemporaryDirectory() as temp:
            path = Path(temp) / "evidence.json"
            observations = AsyncMock(side_effect=ConnectionClosedError(None, None))
            with (patch.object(replay, "replay_trial", observations),
                  patch.object(replay, "has_loopback_listener", return_value=False)):
                await replay.run_replay(123, psutil.Process(), [{}], {"resources": {}, "trials": []}, path)
            snapshot = json.loads(path.read_text(encoding="utf-8"))
        observations.assert_awaited_once()
        self.assertFalse(snapshot["warmup_ok"])
        self.assertEqual(snapshot["replay_stopped_reason"], "owned-listener-unavailable-after-warmup")
        self.assertEqual(snapshot["trials"], [])

    async def test_server_exit_keeps_long_attempt_and_sampler_gap(self):
        clip = {"id": "L01", "mode": "long", "duration_s": 1800,
                "reference": "Alice arrived", "entities": [], "sha256": "0" * 64}
        ready = {"outcome": "success", "text": "Alice arrived"}
        with tempfile.TemporaryDirectory() as temp:
            path = Path(temp) / "evidence.json"
            owned = psutil.Process()
            with (patch.object(replay, "replay_trial",
                               AsyncMock(side_effect=[ready, ConnectionClosedError(None, None)])),
                  patch.object(replay, "idle_resources", AsyncMock(return_value={})),
                  patch.object(owned, "is_running", return_value=False)):
                await replay.run_replay(123, owned, [clip], {"resources": {}, "trials": []}, path)
            snapshot = json.loads(path.read_text(encoding="utf-8"))
        trial, = snapshot["trials"]
        self.assertEqual(trial["id"], "L01")
        self.assertEqual(trial["fixture_gap"], "ConnectionClosedError")
        self.assertGreater(snapshot["resources"]["long_sample_errors"], 0)
        self.assertFalse(snapshot["resources"]["long_rss_window_covered"])

    async def test_long_replay_passes_observed_boundaries_to_sampler(self):
        clip = {"id": "L01", "mode": "long", "duration_s": 1800,
                "reference": "Alice arrived", "entities": [], "sha256": "0" * 64}
        final = {"outcome": "success", "text": "Alice arrived", "stop_to_final_text_ms": 500,
                 "stream_started_at": 12, "stop_requested_at": 1812, "final_received_at": 1812.5}
        samples = replay.ProcessSamples(os.getpid())
        with (tempfile.TemporaryDirectory() as temp,
              patch.object(replay, "replay_trial", AsyncMock(return_value=final)),
              patch.object(replay, "idle_resources", AsyncMock(return_value={})),
              patch.object(replay, "ProcessSamples", return_value=samples),
              patch.object(samples, "long", return_value={}) as summary):
            await replay.run_replay(123, psutil.Process(), [clip], {"resources": {}, "trials": []},
                                    Path(temp) / "evidence.json")
        summary.assert_called_once_with(12, 1812, 1812.5)

    async def test_gpu_rechecks_same_owned_process_after_readiness(self):
        owned = Mock()
        with (patch.object(replay, "gpu_owner", return_value=({"port": 123}, owned)),
              patch.object(replay, "wait_health", AsyncMock(return_value={"runtime": {}})),
              patch.object(replay, "has_loopback_listener", return_value=False) as verify,
              self.assertRaisesRegex(ValueError, "no longer owns")):
            await replay.run_gpu(SimpleNamespace(output=None, entity_audit=None))
        verify.assert_called_once_with(owned, 123)

    def test_validates_loopback_listener_on_specific_port(self):
        def listener(ip, port):
            return SimpleNamespace(status=psutil.CONN_LISTEN, laddr=SimpleNamespace(ip=ip, port=port))

        process = Mock()
        process.net_connections.return_value = [listener("127.0.0.1", 123), listener("0.0.0.0", 456)]
        self.assertTrue(replay.has_loopback_listener(process, 123))
        self.assertFalse(replay.has_loopback_listener(process, 456))
        self.assertFalse(replay.has_loopback_listener(process, 789))

    def test_long_sampling_requires_continuous_window_and_no_sampler_errors(self):
        samples = replay.ProcessSamples(os.getpid())
        identity = (1, 1.0)
        rss = {"app": {}, "server": {identity: replay.GIB}}
        samples.samples = [replay.ProcessSample(float(second), {identity: 0}, rss) for second in range(1802)]
        samples.samples.append(replay.ProcessSample(1803, {identity: 0}, {"app": {}, "server": {identity: 3 * replay.GIB}}))
        covered = samples.long(0, 1800, 1801)
        self.assertTrue(covered["long_rss_window_covered"])
        self.assertEqual(covered["long_peak_rss_gib"], 1)
        samples.samples = [row for row in samples.samples if not 600 < row.stamp < 630]
        uncovered = samples.long(0, 1800, 1801)
        self.assertFalse(uncovered["long_rss_window_covered"])
        self.assertIsNone(uncovered["long_rss_breakdown"]["server"]["minute5_bytes"])
        self.assertIsNone(uncovered["long_rss_breakdown"]["server"]["minute30_bytes"])
        with patch.object(replay.psutil, "_ppid_map", side_effect=psutil.AccessDenied):
            samples.sample()
        self.assertEqual(samples.long(0, 1800, 1801)["long_sample_errors"], 1)

    def test_long_rss_attributes_growth_to_managed_server_tree(self):
        app = sample_process(1, 100)
        renderer = sample_process(2, 25)
        server = sample_process(3, 50, created=2.0)
        worker = sample_process(4, 10, created=3.0)
        stale_worker = sample_process(5, 500)  # Child of an earlier lifetime of PID 3.
        processes = {process.pid: process for process in (renderer, server, worker, stale_worker)}
        sampler = replay.ProcessSamples(app, server_identity=(3, 2.0))

        with (patch.object(replay.time, "perf_counter", side_effect=range(1802)),
              patch.object(replay.psutil, "Process", side_effect=processes.__getitem__),
              patch.object(replay.psutil, "_ppid_map", return_value={2: 1, 3: 1, 4: 3, 5: 3}) as snapshot):
            for second in range(1802):
                if second == 301:
                    renderer.rss = 5
                    server.rss = 90
                if second == 1801:
                    server.rss = 150  # Finalization occurs after the growth window.
                sampler.sample()

        self.assertEqual(snapshot.call_count, 1802)
        app.children.assert_not_called()
        server.children.assert_not_called()
        summary = sampler.long(0, 1800, 1801)
        self.assertTrue(summary["long_rss_window_covered"])
        self.assertAlmostEqual(summary["long_rss_growth_pct"], 100 * 20 / 185)
        self.assertEqual(summary["long_peak_rss_gib"], 265 / replay.GIB)
        breakdown = summary["long_rss_breakdown"]
        self.assertEqual(breakdown["app"]["minute5_bytes"], 125)
        self.assertEqual(breakdown["app"]["minute30_bytes"], 105)
        self.assertEqual(breakdown["server"]["minute5_bytes"], 60)
        self.assertEqual(breakdown["server"]["minute30_bytes"], 100)
        self.assertEqual(breakdown["server"]["peak_bytes"], 160)
        self.assertEqual(breakdown["server"]["processes"], [
            {"pid": 3, "instance_id": 3, "peak_bytes": 150, "minute5_bytes": 50, "minute30_bytes": 90},
            {"pid": 4, "instance_id": 4, "peak_bytes": 10, "minute5_bytes": 10, "minute30_bytes": 10},
        ])

    def test_reused_managed_server_pid_invalidates_long_coverage(self):
        app = sample_process(1, 100)
        server = sample_process(2, 50)
        processes = {2: server}
        sampler = replay.ProcessSamples(app, server_identity=(2, 1.0))

        with (patch.object(replay.time, "perf_counter", side_effect=range(1802)),
              patch.object(replay.psutil, "Process", side_effect=processes.__getitem__),
              patch.object(replay.psutil, "_ppid_map", return_value={2: 1})):
            for second in range(1802):
                if second == 1800:
                    processes[2] = sample_process(2, 200, created=2.0)
                sampler.sample()

        summary = sampler.long(0, 1800, 1801)
        self.assertFalse(summary["long_rss_window_covered"])
        self.assertIsNone(summary["long_rss_growth_pct"])
        server_rss = summary["long_rss_breakdown"]["server"]
        self.assertEqual(server_rss["peak_bytes"], 50)
        self.assertIsNone(server_rss["minute30_bytes"])
        self.assertEqual(summary["long_sample_errors"], 2)

    def test_rss_evidence_distinguishes_reused_pids(self):
        app = sample_process(1, 100)
        server = sample_process(2, 50)
        renderer = sample_process(3, 25)
        processes = {2: server, 3: renderer}
        sampler = replay.ProcessSamples(app, server_identity=(2, 1.0))

        with (patch.object(replay.time, "perf_counter", side_effect=range(1802)),
              patch.object(replay.psutil, "Process", side_effect=processes.__getitem__),
              patch.object(replay.psutil, "_ppid_map", return_value={2: 1, 3: 1})):
            for second in range(1802):
                if second == 1000:
                    processes[3] = sample_process(3, 125, created=2.0)
                sampler.sample()

        summary = sampler.long(0, 1800, 1801)
        self.assertTrue(summary["long_rss_window_covered"])
        first, second = (row for row in summary["long_rss_breakdown"]["app"]["processes"]
                         if row["pid"] == renderer.pid)
        self.assertNotEqual(first["instance_id"], second["instance_id"])
        self.assertEqual((first["minute5_bytes"], first["minute30_bytes"]), (25, None))
        self.assertEqual((second["minute5_bytes"], second["minute30_bytes"]), (None, 125))

    def test_long_rss_growth_ignores_transient_decode_spike_at_minute30(self):
        self.assertIs(hosted.ProcessSamples, replay.ProcessSamples)
        app = sample_process(1, 300)
        server = sample_process(2, 400)
        sampler = replay.ProcessSamples(app, server_identity=(2, 1.0))

        with (patch.object(replay.time, "perf_counter", side_effect=range(1802)),
              patch.object(replay.psutil, "Process", side_effect={2: server}.__getitem__),
              patch.object(replay.psutil, "_ppid_map", return_value={2: 1})):
            for second in range(1802):
                server.rss = 640 if 1797 <= second <= 1800 else 400
                sampler.sample()

        summary = sampler.long(0, 1800, 1801)
        self.assertTrue(summary["long_rss_window_covered"])
        self.assertEqual(summary["long_rss_window"], {
            "duration_s": 1801, "sampled_s": 1801, "stop_elapsed_s": 1800,
            "start_gap_s": 0, "end_gap_s": 0, "max_gap_s": 1,
        })
        self.assertEqual(summary["long_rss_growth_pct"], 0.0)
        self.assertEqual(summary["long_peak_rss_gib"], 940 / replay.GIB)
        self.assertEqual(summary["long_rss_breakdown"]["server"]["peak_bytes"], 640)
        self.assertEqual(summary["long_rss_breakdown"]["server"]["minute5_bytes"], 400)
        self.assertEqual(summary["long_rss_breakdown"]["server"]["minute30_bytes"], 400)
        gates = {row[1]: row for row in score.assess("far-quiet", {"resources": summary})}
        self.assertEqual(gates["Long RSS growth, minute 5 → 30"][4], "PASS")
        self.assertEqual(gates["Long peak RSS"][4], "PASS")

    def test_long_rss_growth_catches_sustained_leak_despite_minute5_spike(self):
        app = sample_process(1, 300)
        server = sample_process(2, 400)
        sampler = replay.ProcessSamples(app, server_identity=(2, 1.0))

        with (patch.object(replay.time, "perf_counter", side_effect=range(1802)),
              patch.object(replay.psutil, "Process", side_effect={2: server}.__getitem__),
              patch.object(replay.psutil, "_ppid_map", return_value={2: 1})):
            for second in range(1802):
                if 297 <= second <= 300:
                    server.rss = 640  # Transient decode spike at minute 5.
                elif second >= 1700:
                    server.rss = 540  # Sustained +20% combined growth (700 -> 840).
                else:
                    server.rss = 400
                sampler.sample()

        summary = sampler.long(0, 1800, 1801)
        self.assertTrue(summary["long_rss_window_covered"])
        self.assertAlmostEqual(summary["long_rss_growth_pct"], 20.0)
        self.assertEqual(summary["long_peak_rss_gib"], 940 / replay.GIB)
        self.assertEqual(summary["long_rss_breakdown"]["server"]["minute5_bytes"], 400)
        self.assertEqual(summary["long_rss_breakdown"]["server"]["minute30_bytes"], 540)
        gates = {row[1]: row for row in score.assess("far-quiet", {"resources": summary})}
        self.assertEqual(gates["Long RSS growth, minute 5 → 30"][4], "FAIL")

    async def _run_virtual_idle(self, app, processes, ppid_map_for_tick, *, initial_delay_s=0.0):
        clock = {"now": 0.0, "tick": 0}
        sample_done = asyncio.Event()
        next_tick = asyncio.Event()
        sleep_calls = []

        async def fake_sleep(seconds):
            sleep_calls.append(seconds)
            for _ in range(int(seconds)):
                await sample_done.wait()
                sample_done.clear()
                clock["now"] = round(clock["now"] + 1.0, 6)
                clock["tick"] += 1
                next_tick.set()
                await sample_done.wait()

        async def fake_wait_for(awaitable, timeout):
            next_tick.clear()
            sample_done.set()
            wait_task = asyncio.ensure_future(awaitable)
            tick_task = asyncio.create_task(next_tick.wait())
            done, pending = await asyncio.wait(
                {wait_task, tick_task}, return_when=asyncio.FIRST_COMPLETED
            )
            for task in pending:
                task.cancel()
            await asyncio.gather(*pending, return_exceptions=True)
            if wait_task in done:
                return wait_task.result()
            raise TimeoutError

        def perf_counter():
            if clock["tick"] == 0 and initial_delay_s and len(sleep_calls) > 0:
                return initial_delay_s
            return clock["now"]

        def ppid_map():
            return ppid_map_for_tick(clock["tick"])

        with (patch.object(replay.time, "perf_counter", side_effect=perf_counter),
              patch.object(replay.asyncio, "sleep", side_effect=fake_sleep),
              patch.object(replay.asyncio, "wait_for", side_effect=fake_wait_for),
              patch.object(replay.psutil, "Process", side_effect=processes.__getitem__),
              patch.object(replay.psutil, "_ppid_map", side_effect=ppid_map)):
            summary = await replay.idle_resources(app, server_identity=(2, 1.0))
        return summary, sleep_calls

    async def test_idle_resources_reaches_120_valid_seconds_with_transient_child_processes(self):
        app = sample_process(1, 300)
        server = sample_process(2, 400)
        transient = sample_process(3, 25)
        processes = {2: server, 3: transient}

        # Single 1-sample transient process with slight startup delay (losing > 2 s out of 122 s,
        # like beta.4 run 46982432202) and multiple transient spawns (6 s lost) both reach >= 120 valid s.
        for label, transient_ticks, initial_delay in (
            ("single-transient", {30}, 0.02),
            ("multiple-transients", {20, 40, 60}, 0.0),
        ):
            with self.subTest(label=label):
                summary, sleep_calls = await self._run_virtual_idle(
                    app,
                    processes,
                    lambda tick, spikes=transient_ticks: {2: 1, 3: 1} if tick in spikes else {2: 1},
                    initial_delay_s=initial_delay,
                )
                self.assertTrue(summary["idle_rss_window_covered"])
                self.assertGreaterEqual(summary["idle_cpu_valid_s"], 120)
                self.assertIsNotNone(summary["idle_cpu_pct"])
                gates = {row[1]: row for row in score.assess("close-moderate", {"resources": summary})}
                self.assertEqual(gates["Idle CPU over 120 seconds"][4], "PASS")
                if len(transient_ticks) > 2:
                    self.assertGreater(len(sleep_calls), 1)

    async def test_idle_resources_stops_extending_when_sample_error_breaks_coverage(self):
        app = sample_process(1, 300)
        server = sample_process(2, 400)

        def ppid_with_error(tick):
            if tick == 10:
                raise psutil.AccessDenied(2)
            return {2: 1}

        summary, sleep_calls = await self._run_virtual_idle(app, {2: server}, ppid_with_error)
        self.assertEqual(len(sleep_calls), 1)
        self.assertEqual(summary["idle_sample_errors"], 1)
        self.assertFalse(summary["idle_rss_window_covered"])
        self.assertIsNone(summary["idle_cpu_pct"])
        gates = {row[1]: row for row in score.assess("close-moderate", {"resources": summary})}
        self.assertEqual(gates["Idle CPU over 120 seconds"][4], "OPEN")
