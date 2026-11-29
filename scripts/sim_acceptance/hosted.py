"""Exercise the retained Eve build on a disposable GitHub-hosted Windows runner."""
from __future__ import annotations

import argparse
import asyncio
import hashlib
import json
import os
import re
import socket
import struct
import subprocess
import sys
import time
import wave
from contextlib import asynccontextmanager, nullcontext
from itertools import pairwise
from pathlib import Path

import psutil
from websockets.asyncio.client import connect
from websockets.exceptions import ConnectionClosed, WebSocketException

sys.path.insert(0, str(Path(__file__).resolve().parents[2]))
from scripts.sim_acceptance.replay import (
    ProcessSamples,
    get_json,
    has_loopback_listener,
    idle_resources,
    process_identity,
    run_replay,
    wait_health,
)
from scripts.sim_acceptance.score import (
    CANCELLATION_FAILURE_PATHS,
    immediate_stop_in_window,
    load_clips,
    text_hash,
    trial_record,
    write_evidence,
)
from scripts.validation_harness import normalize_text

HERE = Path(__file__).resolve().parent
MODEL = "small"
LEGACY_PASTE_READINESS_COMMIT = "22aa01d70a10fc8b52668866ff1c0bd5ac02c751"
NO_WINDOW = getattr(subprocess, "CREATE_NO_WINDOW", 0)
CDP_SCRIPT = """(() => {
  window.eveQaState = { finals: [], editorDuringSpeech: 0, history: [], recording: null, delivery: null };
  window.murmurMain.onTranscription(payload => {
    if (payload.type === 'final') window.eveQaState.finals.push(payload.text);
    else window.eveQaState.editorDuringSpeech++;
  });
  window.murmurMain.onRecordingState(payload => {
    window.eveQaState.recording = payload;
    if (payload.delivery) window.eveQaState.delivery = payload.delivery;
  });
  window.murmurMain.onNewHistoryEntry(payload => window.eveQaState.history.push(payload.id));
  return true;
})()"""
LISTENING = {"listening", "transcribing"}
DESKTOP_COMMAND_TIMEOUT_S = 10
FIXTURE_ERRORS = (OSError, TimeoutError, RuntimeError, WebSocketException)
# Export only complete helper startup records with fixed labels and numeric fields.
HELPER_CHANNEL_FIELD = r'channel="(?:snapshot|paste)"'
HELPER_STARTUP_LOG = re.compile(
    r'\[[0-9]{4}-[0-9]{2}-[0-9]{2} [0-9]{2}:[0-9]{2}:[0-9]{2}\] (?:'
    rf'INFO  \[PasteHelper\] Paste helper ready {HELPER_CHANNEL_FIELD} spawnToReadyMs=[0-9]{{1,8}}'
    rf'|WARN  \[PasteHelper\] Paste helper failed during startup {HELPER_CHANNEL_FIELD} reason="'
    r'(?:Paste helper (?:request timed out|exited|process failed|input closed|output failed)'
    r'|Malformed paste helper response|Oversized paste helper response'
    r'|Could not write paste helper request|Paste operation cancelled)"'
    rf'|WARN  \[PasteHelper\] Paste helper startup diagnostics {HELPER_CHANNEL_FIELD} '
    r'exitCode=(?:null|-?[0-9]{1,10}) diagnostic="'
    r'(?:add_type_failed|tracker_start_timeout|tracker_start_failed|other_stderr|no_stderr)")'
)
# Match the app trace allowlist before copying a reason into public evidence.
PASTE_PRE_DISPATCH_REASONS = {
    "helper_absent", "helper_unready", "helper_busy", "rpc_timeout", "no_hwnd",
    "keydown_unverified", "tracker_unready", "tracker_unavailable", "focus_changed",
    "no_target", "superseded", "clipboard_baseline_read_failed", "clipboard_write_failed",
    "clipboard_written_read_failed", "clipboard_written_text_changed",
    "clipboard_ownership_read_failed", "clipboard_ownership_changed", "clipboard_sequence_unavailable",
    "clipboard_authorization_read_failed", "clipboard_authorization_changed", "paste_expired",
    "native_clipboard_changed", "native_foreground_changed",
    "paste_helper_not_ready", "paste_prepare_failed", "paste_not_authorized",
    "clipboard_finalization_timeout", "clipboard_delivery_failed",
}
FIXTURE_REASONS = {
    "bundled-replay-server-exited", "cancellation-force-stop-unverified",
    "cdp-command-error", "cdp-http-unreachable",
    "cdp-websocket-unavailable", "desktop-command-timeout", "desktop-editor-exited", "desktop-reply-invalid",
    "desktop-editor-unavailable", "editor-foreground-unavailable", "editor-no-longer-foreground",
    "fake-track-did-not-end", "global-hotkey-unobserved", "installed-version-mismatch",
    "invalid-hosted-scratch", "main-renderer-unavailable", "managed-model-not-ready-in-app",
    "managed-server-listener-mismatch", "managed-server-no-longer-owned",
    "managed-server-ownership-unverified", "packaged-model-not-ready", "qa-clipboard-allocation-failed",
    "qa-clipboard-lock-failed", "qa-clipboard-seed-failed", "qa-clipboard-unavailable",
    "renderer-command-error", "renderer-preload-unavailable", "replay-server-pid-mismatch",
    "replay-server-listener-mismatch",
    "sendinput-unavailable", "settings-save-unobserved", "socket-did-not-enter-ready",
    "unexpected-cdp-endpoint", "unknown-desktop-command", "warmup-clipboard-not-restored",
    "warmup-editor-insertion-unobserved", "warmup-editor-insertion-timing-unobserved",
    "warmup-editor-stop-key-unobserved",
    "warmup-native-editor-control-unobserved", "warmup-packaged-capture-unavailable",
    "warmup-paste-skipped-before-helper",
} | {f"fake-capture-no-first-audio-{phase}" for phase in (
    "idle", "listening", "transcribing", "processing", "success", "notice", "error"
)}


class FixtureUnavailable(RuntimeError):
    pass


def fixture_reason(error):
    if isinstance(error, FixtureUnavailable):
        reason = str(error)
        return reason if reason in FIXTURE_REASONS else "unspecified-fixture"
    if isinstance(error, ConnectionClosed):
        return "cdp-connection-closed"
    return type(error).__name__


def app_ready(state, owner, *, candidate_commit):
    """Eve shows Ready: its managed engine is loaded and auto-paste is settled.

    `degraded` still counts: Eve reports it after a bounded wait and keeps
    the copy and History fallback, which the trial then observes.
    The verified legacy candidate predates the readiness field.
    """
    return (bool(state)
            and state.get("status") == "running"
            and state.get("pid") == owner["pid"]
            and state.get("port") == owner["port"]
            and (state.get("engineStatus") or {}).get("status") == "ready"
            and (state.get("pasteReadiness") in ("ready", "degraded", "off")
                 or (candidate_commit == LEGACY_PASTE_READINESS_COMMIT and "pasteReadiness" not in state)))


async def poll(observe, condition, seconds, *, failure=None):
    deadline = time.perf_counter() + seconds
    while time.perf_counter() < deadline:
        value = await observe()
        if condition(value):
            return value
        await asyncio.sleep(.08)
    if failure is not None:
        raise FixtureUnavailable(failure)
    raise TimeoutError("observation-timeout")


async def http(port, endpoint):
    try:
        return await asyncio.to_thread(get_json, port, endpoint)
    except OSError:
        return None


def cdp_socket(target, port, kind):
    url = target.get("webSocketDebuggerUrl", "")
    if not re.fullmatch(rf"ws://127\.0\.0\.1:{port}/devtools/{kind}/[\w-]+", url):
        raise FixtureUnavailable("unexpected-cdp-endpoint")
    return url


async def open_cdp(target, port, kind):
    url = cdp_socket(target, port, kind)
    try:
        return await connect(url, close_timeout=2, proxy=None)
    except (OSError, TimeoutError, WebSocketException) as error:
        raise FixtureUnavailable("cdp-websocket-unavailable") from error


class Cdp:
    def __init__(self, ws):
        self.ws = ws
        self.sequence = 0

    async def send(self, method, params=None):
        self.sequence += 1
        await self.ws.send(json.dumps({"id": self.sequence, "method": method, "params": params or {}}))
        async with asyncio.timeout(10):
            while True:
                result = json.loads(await self.ws.recv())
                if result.get("id") == self.sequence:
                    if "error" in result:
                        raise FixtureUnavailable("cdp-command-error")
                    return result["result"]

    async def eval(self, expression):
        result = await self.send("Runtime.evaluate", {
            "expression": expression, "awaitPromise": True, "returnByValue": True,
        })
        if result.get("exceptionDetails"):
            raise FixtureUnavailable("renderer-command-error")
        return result["result"].get("value")


class Desktop:
    def __init__(self, process):
        self.process = process
        self.sequence = 0

    async def send(self, action, **fields):
        if self.process.returncode is not None:
            raise FixtureUnavailable("desktop-editor-exited")
        self.sequence += 1
        request_id = self.sequence
        try:
            async with asyncio.timeout(DESKTOP_COMMAND_TIMEOUT_S):
                request = {**fields, "id": request_id, "action": action}
                self.process.stdin.write((json.dumps(request) + "\n").encode())
                await self.process.stdin.drain()
                while True:
                    raw = await self.process.stdout.readline()
                    if not raw:
                        raise FixtureUnavailable("desktop-editor-unavailable")
                    try:
                        reply = json.loads(raw)
                    except (ValueError, UnicodeError):
                        raise FixtureUnavailable("desktop-reply-invalid") from None
                    reply_id = reply.get("id") if isinstance(reply, dict) else None
                    if type(reply_id) is not int or not 0 < reply_id <= request_id:
                        raise FixtureUnavailable("desktop-reply-invalid")
                    if reply_id == request_id:
                        break
        except TimeoutError as error:
            raise FixtureUnavailable("desktop-command-timeout") from error
        if isinstance(reply.get("error"), str):
            raise FixtureUnavailable(reply["error"])
        if "result" not in reply:
            raise FixtureUnavailable("desktop-reply-invalid")
        return reply["result"]


def localhost_port():
    with socket.socket() as listener:
        listener.bind(("127.0.0.1", 0))
        return listener.getsockname()[1]


def stop_owned_tree(process):
    if process.poll() is not None:
        return
    root = psutil.Process(process.pid)
    children = root.children(recursive=True)
    for member in [*reversed(children), root]:
        try:
            member.kill()
        except psutil.NoSuchProcess:
            pass
    process.wait(timeout=20)


def start_process(command, cwd, env, stdout, stderr):
    with stdout.open("wb") as out, stderr.open("wb") as err:
        return subprocess.Popen(command, cwd=cwd, env=env, stdin=subprocess.DEVNULL,
                                stdout=out, stderr=err, creationflags=NO_WINDOW)


def runtime_environment(root):
    env = os.environ.copy()
    for name in ("GH_TOKEN", "GITHUB_TOKEN", "HF_TOKEN", "HUGGING_FACE_HUB_TOKEN"):
        env.pop(name, None)
    env.update({
        "TEMP": str(root / "runtime-temp"), "TMP": str(root / "runtime-temp"),
        "HF_HOME": str(root / "hf"), "HF_HUB_CACHE": str(root / "hf" / "hub"),
        "HUGGINGFACE_HUB_CACHE": str(root / "hf" / "hub"),
        "HF_HUB_DISABLE_IMPLICIT_TOKEN": "1", "HF_HUB_DISABLE_TELEMETRY": "1",
        "HF_HUB_DOWNLOAD_TIMEOUT": "120", "PYTHONNOUSERSITE": "1",
        "CUDA_VISIBLE_DEVICES": "-1", "MURMUR_PERF_TRACE": "1",
        "MURMUR_WHISPER_DEVICE": "cpu", "MURMUR_WHISPER_LANGUAGE": "en",
    })
    return env


def candidate_settings(profile):
    profile.mkdir(parents=True, exist_ok=True)
    defaults = profile / "settings.json"
    if not defaults.exists():
        hotkey = {"ctrlKey": False, "altKey": False, "shiftKey": False, "metaKey": False}
        write_evidence(defaults, {
            "hotkey": {**hotkey, "keycode": 0x43},
            "longHotkey": {**hotkey, "keycode": 0x44},
            "holdToTalk": False, "startMinimized": False, "serverAutoStart": True,
            "autoCopy": False, "autoPaste": True, "restoreClipboardAfterPaste": True,
            "dictationMode": "raw", "silenceTimeout": 15,
        })
        write_evidence(profile / "server-settings.json", {"whisper_model": MODEL})
    else:
        settings = json.loads(defaults.read_text(encoding="utf-8"))
        if settings.get("autoCopy") is not False:
            settings["autoCopy"] = False
            write_evidence(defaults, settings)


async def close_app(process, browser):
    already_exited = process.poll() is not None
    request_sent = False
    try:
        if browser is not None and not already_exited:
            try:
                await asyncio.wait_for(
                    browser.send(json.dumps({"id": 1, "method": "Browser.close"})), timeout=3,
                )
                request_sent = True
            except FIXTURE_ERRORS:
                pass
        try:
            exit_code = await asyncio.to_thread(process.wait, 12)
        except subprocess.TimeoutExpired:
            path = "forced-after-timeout"
            try:
                await asyncio.to_thread(stop_owned_tree, process)
            except (psutil.Error, OSError, subprocess.TimeoutExpired):
                path = "force-stop-unverified"
        else:
            if already_exited:
                path = "already-exited"
            elif not request_sent:
                path = "close-request-unobserved"
            else:
                path = "graceful" if exit_code == 0 else "nonzero-exit"
        return {"exit_path": path, "close_request_sent": request_sent}
    finally:
        if browser is not None:
            try:
                await browser.close()
            except FIXTURE_ERRORS:
                pass


@asynccontextmanager
async def app_session(root, install, clip, *, candidate_commit, trace=True, label=None, wait_for_model=True,
                      offline_cache=None, exit_observation=None):
    profile = root / "profile" / "Eve"
    candidate_settings(profile)
    env = runtime_environment(root)
    env["MURMUR_PERF_TRACE"] = "1" if trace else "0"
    if offline_cache is not None:
        env.update({
            "HF_HOME": str(offline_cache), "HF_HUB_CACHE": str(offline_cache / "hub"),
            "HUGGINGFACE_HUB_CACHE": str(offline_cache / "hub"), "HF_HUB_OFFLINE": "1",
        })
    cdp_port = localhost_port()
    name = label or clip["id"]
    stdout, stderr = (root / f"{name}.{stream}.log" for stream in ("out", "err"))
    process = start_process([
        str(install / "Eve.exe"), "--eve-qa-isolation", f"--eve-qa-user-data-root={profile}",
        f"--remote-debugging-port={cdp_port}", "--remote-debugging-address=127.0.0.1",
        "--use-fake-ui-for-media-stream", "--use-fake-device-for-media-stream",
        "--autoplay-policy=no-user-gesture-required",
        f"--use-file-for-fake-audio-capture={clip['audio']}%noloop",
    ], install, env, stdout, stderr)
    browser = None
    try:
        version = await poll(lambda: http(cdp_port, "/json/version"), bool, 20,
                             failure="cdp-http-unreachable")
        browser = await open_cdp(version, cdp_port, "browser")
        url = (install / "resources/app.asar/dist/renderer/app/index.html").as_uri().lower()
        pages = await poll(lambda: http(cdp_port, "/json/list"), lambda targets: bool(targets)
                           and any(page.get("url", "").lower() == url for page in targets), 20,
                           failure="main-renderer-unavailable")
        target, = [page for page in pages if page.get("type") == "page" and page.get("url", "").lower() == url]
        async with await open_cdp(target, cdp_port, "page") as ws:
            main = Cdp(ws)
            main.port = cdp_port
            await poll(lambda: main.eval("typeof window.murmurMain?.getAppVersion === 'function'"), bool, 15,
                       failure="renderer-preload-unavailable")
            version = await main.eval("window.murmurMain.getAppVersion()")
            if version != "0.9.0-beta.1":
                raise FixtureUnavailable("installed-version-mismatch")
            await main.eval(CDP_SCRIPT)
            owner_file = profile / "server.pid"

            async def server_port():
                if not owner_file.exists():
                    return None
                owner = json.loads(owner_file.read_text(encoding="utf-8"))
                server = next((child for child in psutil.Process(process.pid).children(recursive=True)
                               if child.pid == owner["pid"]), None)
                if server is None:
                    return None
                try:
                    executable = Path(server.exe()).resolve()
                    identity = process_identity(server)
                except psutil.NoSuchProcess:
                    return None
                if not executable.is_relative_to(install / "resources/server") or not server.is_running():
                    return None
                return {**owner, "identity": identity}

            owner = await poll(server_port, bool, 45, failure="managed-server-ownership-unverified")
            if wait_for_model:
                try:
                    await wait_health(owner["port"], "cpu", MODEL, 720)
                except (RuntimeError, TimeoutError) as error:
                    raise FixtureUnavailable("packaged-model-not-ready") from error
                # The app rejects dictation until its own managed-server
                # snapshot is ready, which can lag the direct health endpoint.
                # Ready also waits, bounded, for the auto-paste helpers.
                await poll(
                    lambda: main.eval("window.murmurMain.getServerStatus()"),
                    lambda state: app_ready(state, owner, candidate_commit=candidate_commit),
                    30, failure="managed-model-not-ready-in-app",
                )
            yield main, process, owner, stdout, stderr
    finally:
        facts = await close_app(process, browser)
        if exit_observation is not None:
            exit_observation.update(facts)


def read_perf(path):
    observations = []
    marker = ' B4_PERF trace="'
    for line in path.read_text(encoding="utf-8", errors="replace").splitlines():
        if marker in line and line.endswith('"'):
            observations.append(json.loads(line.split(marker, 1)[1][:-1]))
    return observations


def detect_paste_diagnostics(*logs):
    signatures = {
        "dispatch_error": "Paste dispatch failed",
        "finalization_timeout": "Clipboard finalization timed out",
        "target_focus_refused": "Could not focus target window before paste",
        "target_invalid": "Target window no longer exists before paste",
        "target_not_foreground": "Target window is not foreground before paste",
        "snapshot_startup_failure": 'Paste helper failed during startup channel="snapshot"',
        "snapshot_startup_exit": 'channel="snapshot" reason="Paste helper exited"',
        "snapshot_startup_timeout": 'channel="snapshot" reason="Paste helper request timed out"',
    }
    text = "\n".join(path.read_text(encoding="utf-8", errors="replace") for path in logs)
    return {name: text.count(marker) for name, marker in signatures.items() if marker in text}


def write_helper_startup_log(root):
    records = []
    for label in ("tls-interrupt", "warmup", "smoke-relaunch"):
        launch_records = []
        for stream in ("out", "err"):
            try:
                path = root / f"{label}.{stream}.log"
                with path.open(encoding="utf-8", errors="replace") as log:
                    for line in log:
                        line = line.rstrip("\r\n")
                        if HELPER_STARTUP_LOG.fullmatch(line):
                            launch_records.append(line)
            except FileNotFoundError:
                continue
        records.extend(f"{label} {line}\n" for line in sorted(launch_records, key=lambda line: line[:21]))
    if records:
        (root / "paste-helper-startup.log").write_text("".join(records), encoding="utf-8")


async def history(main):
    rows = await main.eval("window.murmurMain.getHistoryEntries(0, 100)")
    if rows["hasMore"]:
        raise RuntimeError("history-observer-limit")
    return {row["id"]: text_hash(row["text"]) for row in rows["entries"]}


def history_digest(entries):
    return text_hash(json.dumps(entries, sort_keys=True, separators=(",", ":")))


def observe_cancellation_history(before, after, *, finalizing):
    added = len(after.keys() - before.keys())
    kept = all(after.get(key) == value for key, value in before.items())
    return {
        "settled_history_preserved": kept,
        "history_entries_added": added,
        "final_saved_before_quit": finalizing and added == 1,
        "history_consistent": kept and added <= int(finalizing),
    }


async def recording(main):
    return (await main.eval("window.murmurMain.getRecordingDebugState()"))["recording"]


@asynccontextmanager
async def overlay_observer(main, install):
    url = (install / "resources/app.asar/dist/renderer/overlay/index.html").as_uri().lower()
    pages = await poll(lambda: http(main.port, "/json/list"), lambda pages: bool(pages)
                       and any(page.get("url", "").lower() == url for page in pages), 15)
    target, = [page for page in pages if page.get("url", "").lower() == url]
    async with await open_cdp(target, main.port, "page") as ws:
        yield Cdp(ws)


async def capture(main, process, desktop, stdout, clip, *, time_idle=False, use_trace=True, audit=None,
                  server_identity=None, app_ready_at=None):
    before = await history(main)
    if time_idle:
        idle = await idle_resources(process.pid, server_identity)
    else:
        idle = {}
    await desktop.send("reset")
    mode = clip["mode"]
    trigger = await desktop.send("key", mode=mode)

    async def first_audio():
        return next((trace for trace in reversed(read_perf(stdout))
                     if trace["main"]["firstAudioSentAt"] is not None), None)

    try:
        if use_trace:
            ready = await poll(first_audio, bool, 8)
        else:
            await poll(lambda: recording(main), lambda value: value["state"] in LISTENING, 8)
            ready = None
    except TimeoutError as error:
        state = await main.eval("window.eveQaState")
        if state["recording"] is None:
            raise FixtureUnavailable("global-hotkey-unobserved") from error
        phase = state["recording"]["state"]
        raise FixtureUnavailable(f"fake-capture-no-first-audio-{phase}") from error
    start = time.perf_counter()
    sampler = ProcessSamples(process.pid, server_identity=server_identity) if mode == "long" else None
    observed_stop = None
    async with sampler.watch() if sampler else nullcontext():
        await asyncio.sleep(clip["duration_s"])
        stop = await desktop.send("key", mode=mode)

        async def final_state():
            return await main.eval("window.murmurMain.getRecordingDebugState()")

        try:
            await poll(final_state, lambda state: state["recording"]["state"] == "idle",
                       180 if mode == "long" else 45)
            timed_out = False
        except TimeoutError:
            timed_out = True
        await asyncio.sleep(1)
        state = await main.eval("window.eveQaState")
        finals = state["finals"]
        final = finals[0] if finals else None
        hypothesis = final if finals else None if timed_out else ""
        gaps = {}
        try:
            editor = await desktop.send("read", final=final)
        except FIXTURE_ERRORS as error:
            editor = None
            gaps["editor_fixture_gap"] = fixture_reason(error)
        try:
            after = await history(main)
        except FIXTURE_ERRORS as error:
            after = None
            gaps["history_fixture_gap"] = fixture_reason(error)
        keys = [stamp for key, stamp in editor["keys"] if key == mode] if editor else []
        if len(keys) == 2 and keys[0] >= trigger and keys[1] >= stop:
            observed_stop = keys[1]
        insertion_times = [
            stamp for stamp in editor["insertions"] if observed_stop is not None and stamp >= observed_stop
        ] if editor else []
        insertion_matches = bool(editor and final and final == editor["text"])
        insertion_ms = ((insertion_times[0] - observed_stop) * 1000
                        if len(insertion_times) == 1 and insertion_matches else None)
        history_facts = {"history_correct": None, "history_before_sha256": history_digest(before),
                         "history_after_sha256": None}
        if after is not None:
            history_restored = all(after.get(key) == value for key, value in before.items())
            delta = {key: value for key, value in after.items() if key not in before}
            history_facts = {
                "history_correct": history_restored and list(delta.values()) == ([text_hash(final)] if final else []),
                "history_delta": len(delta), "history_count": len(after),
                "history_before_sha256": history_digest(before), "history_after_sha256": history_digest(after),
            }
        delivery_facts = {
            "insertion_count": len(editor["insertions"]), "insert_matches_final": insertion_matches,
            "clipboard_restored": editor["clipboard_restored"],
            "clipboard_matches_final": editor["clipboard_matches_final"],
        } if editor else {"insertion_count": None}
        marks, paste_diagnostics = {}, {}
        paste_pre_dispatch_reason = None
        try:
            completed = next((row for row in reversed(read_perf(stdout))
                              if ready and row["correlationId"] == ready["correlationId"]
                              and row["status"] == "complete"), {})
            marks = completed.get("main", {})
            reason = completed.get("pastePreDispatchReason")
            if isinstance(reason, str) and reason in PASTE_PRE_DISPATCH_REASONS:
                paste_pre_dispatch_reason = reason
            paste_diagnostics = detect_paste_diagnostics(
                stdout, stdout.with_name(stdout.name.replace(".out.log", ".err.log"))
            )
        except OSError as error:
            gaps["paste_diagnostics_gap"] = fixture_reason(error)
        stop_mark, final_mark = marks.get("stopRequestedAt"), marks.get("finalReceivedAt")
        internal = final_mark - stop_mark if stop_mark is not None and final_mark is not None else None
        difference = insertion_ms - internal if insertion_ms is not None and internal is not None else None
        record = trial_record(
            clip, hypothesis, output_observed=hypothesis is not None,
            failed=timed_out or len(finals) != 1, accuracy_source="packaged-final",
            delivery=state["delivery"], final_count=len(finals),
            live_partial_count=state["editorDuringSpeech"], stop_to_insert_ms=insertion_ms,
            main_stop_to_final_ms=internal, capture_elapsed_s=stop - trigger,
            observed_insert_overhead_ms=difference if difference is not None and difference >= 0 else None,
            capture_startup_s=start - trigger, timed_out=timed_out,
            editor_stop_key_observed=observed_stop is not None,
            paste_helper_request_observed=marks.get("pasteHelperRequestSentAt") is not None,
            paste_helper_response_observed=marks.get("pasteHelperResponseAt") is not None,
            paste_pre_dispatch_reason=paste_pre_dispatch_reason,
            paste_diagnostics=paste_diagnostics,
            **gaps, **history_facts, **delivery_facts,
        )
        if audit is not None:
            audit.observe(clip, hypothesis, record)
        if app_ready_at is not None:
            record["app_ready_to_first_hotkey_ms"] = (trigger - app_ready_at) * 1000
        ended = time.perf_counter()
    if sampler:
        idle.update(sampler.long(start, observed_stop, ended))
    return record, idle


def kill_managed_server(process, owner):
    server = next((child for child in psutil.Process(process.pid).children(recursive=True)
                   if child.pid == owner["pid"]), None)
    if server is None:
        raise FixtureUnavailable("managed-server-no-longer-owned")
    if not has_loopback_listener(server, owner["port"]):
        raise FixtureUnavailable("managed-server-listener-mismatch")
    server.kill()
    server.wait(10)


async def interrupt_download(root, install, clip, *, candidate_commit):
    async with app_session(root, install, clip, label="tls-interrupt",
                           candidate_commit=candidate_commit, wait_for_model=False) as (_, process, owner, _, _):
        async def downloading():
            health = await http(owner["port"], "/health")
            state = (health or {}).get("model_download") or {}
            if state.get("phase") != "downloading":
                return None
            received, total = state.get("downloaded_bytes"), state.get("total_bytes")
            return received if received and (total is None or received < total) else None

        received = await poll(downloading, lambda count: count and count > 0, 120)
        kill_managed_server(process, owner)
        return received


async def abrupt_socket(port, scratch):
    from scripts.perf_regression_benchmark import validate_url

    url = validate_url(f"ws://127.0.0.1:{port}/transcribe")
    temp_before = set(scratch.iterdir())
    baseline = (await http(port, "/health"))["active_sessions"]
    observations = []
    for _ in range(2):
        async with connect(url, close_timeout=2, proxy=None) as client:
            await client.send(json.dumps({"frame": "control", "type": "start", "silence_timeout": 60}))
            first = json.loads(await asyncio.wait_for(client.recv(), 5))
            if first.get("type") != "ready":
                raise FixtureUnavailable("socket-did-not-enter-ready")
            await client.send(struct.pack(">HHB", 0, 3200, 0) + b"\0" * 6400)
            during = await poll(lambda: http(port, "/health"),
                                lambda health: health and health["active_sessions"] == baseline + 1, 5)
            client.transport.abort()
        after = await poll(lambda: http(port, "/health"),
                           lambda health: health and health["active_sessions"] == baseline, 10)
        observations.append([during["active_sessions"], after["active_sessions"]])
    return {
        "sessions_before": baseline, "sessions_during_after": observations,
        "scratch_entries_unchanged": set(scratch.iterdir()) == temp_before,
    }


def observe_immediate_stop(started, stopped, keys, trace):
    elapsed = (stopped - started) * 1000 if stopped is not None else None
    key_elapsed = next(((stamp - started) * 1000 for key, stamp in keys
                        if key == "quick-release" and stopped is not None and stamp >= stopped), None)
    app_elapsed = trace.get("hotkeyToStopAcceptedMs")
    if "hotkeyToStopAcceptedMs" not in trace:
        # Published beta.1 exports both accept marks on the same main-process clock.
        marks = trace.get("main", {})
        app_start, app_stop = marks.get("hotkeyAt"), marks.get("stopRequestedAt")
        if type(app_start) in (int, float) and type(app_stop) in (int, float):
            app_elapsed = app_stop - app_start
    observation = {
        "stop_sent": stopped is not None,
        "stop_key_observed": key_elapsed is not None,
        "stop_elapsed_ms": elapsed,
        "stop_key_elapsed_ms": key_elapsed,
        "app_stop_elapsed_ms": app_elapsed if type(app_elapsed) in (int, float) else None,
    }
    return {**observation, "stop_in_window": immediate_stop_in_window(observation)}


async def robustness(root, install, desktop, quick, evidence, output):
    scenarios = evidence["robustness"]
    candidate_commit = evidence["candidate"]["commit"]

    def save(name, status, **fields):
        scenarios[name] = {"status": status, **fields}
        write_evidence(output, evidence)

    async def recover(label, *, cancellation_baseline=None):
        async with app_session(root, install, quick, candidate_commit=candidate_commit,
                               label=f"{label}-recovery") as (main, process, _, log, _):
            # The cancelled dictation is the sole possible new entry before
            # recovery starts. A final that wins the race with quit saves here.
            restored = await history(main) if cancellation_baseline is not None else None
            record, _ = await capture(main, process, desktop, log, quick)
            if restored is not None:
                record["cancellation_history"] = observe_cancellation_history(
                    cancellation_baseline, restored, finalizing=label == "cancel-final",
                )
            return record

    def delivered(record):
        return (not record["failed"] and record["insertion_count"] == record["final_count"] == 1
                and record["insert_matches_final"] and record["clipboard_restored"]
                and record["history_correct"] and not record["live_partial_count"])

    async def microphone_scenario(label, clip, missing=False):
        async with app_session(root, install, clip, candidate_commit=candidate_commit,
                               label=label) as (main, _, _, stdout, _):
            before = await history(main)
            immediate = label == "immediate-stop"
            if missing:
                await main.eval("window.murmurMain.updateSetting('selectedDeviceId','qa-unavailable-device')")
            if immediate:
                # Two short presses within the guard are interpreted as a Long double-tap.
                await main.eval("window.murmurMain.updateSetting('holdToTalk',true)")
            try:
                await desktop.send("reset")
                if immediate:
                    try:
                        started = await desktop.send("key", mode="quick", phase="down")
                        await asyncio.sleep(.25)
                        was_listening = (await recording(main))["state"] in LISTENING
                    finally:
                        stopped = await desktop.send("key", mode="quick", phase="up")
                else:
                    started = await desktop.send("key", mode="quick")
                    await asyncio.sleep(5 if label == "silence" else .25)
                    was_listening = (await recording(main))["state"] in LISTENING
                    stopped = await desktop.send("key", mode="quick") if was_listening else None
                await poll(lambda: recording(main), lambda state: state["state"] == "idle", 25)
                after = await history(main)
                attempt = await desktop.send("read")
                state = await main.eval("window.eveQaState")
                timing = {}
                if immediate:
                    try:
                        traces = read_perf(stdout)
                    except OSError:
                        traces = []
                    trace = next((trace for trace in reversed(traces)
                                  if trace["status"] in {"complete", "closed"}), {})
                    timing = observe_immediate_stop(started, stopped, attempt["keys"], trace)
            finally:
                if missing:
                    await main.eval("window.murmurMain.updateSetting('selectedDeviceId','default')")
                if immediate:
                    await main.eval("window.murmurMain.updateSetting('holdToTalk',false)")
        recovery = await recover(label)
        ok = (before == after and not attempt["insertions"] and delivered(recovery)
              and recovery["history_before_sha256"] == history_digest(before)
              and state["recording"] is not None)
        status = "PASS" if ok else "FAIL"
        if immediate and not timing["stop_in_window"]:
            status = "OPEN"
        save(label, status, fault_insertions=len(attempt["insertions"]),
             recovery_insertions=recovery["insertion_count"], history_unchanged=before == after,
             listening_at_check=was_listening, **timing)

    async def paste_safety(label):
        async with app_session(root, install, quick, candidate_commit=candidate_commit, label=label) as (main, _, _, _, _):
            before = await history(main)
            if label == "focus-safety":
                await main.eval("window.murmurMain.updateSetting('autoCopy',true)")
            await desktop.send("reset")
            await desktop.send("key", mode="long" if label == "busy" else "quick")
            await poll(lambda: recording(main), lambda state: state["state"] in LISTENING, 5)
            await asyncio.sleep(quick["duration_s"])
            if label == "focus-safety":
                await desktop.send("replace-editor")
                await desktop.send("key", mode="quick")
            else:
                await desktop.send("key", mode="long")
                await poll(lambda: recording(main), lambda state: state["state"] == "processing", 3)
                await desktop.send("key", mode="long")
            await poll(lambda: recording(main), lambda state: state["state"] == "idle", 45)
            await asyncio.sleep(1)
            state = await main.eval("window.eveQaState")
            final = state["finals"][0] if len(state["finals"]) == 1 else None
            attempt = await desktop.send("read", final=final)
            after = await history(main)
            kept = all(after.get(key) == value for key, value in before.items())
            delta = list({key: value for key, value in after.items() if key not in before}.values())
            history_ok = kept and final and delta == [text_hash(final)]
            if label == "focus-safety":
                delivery_ok = (not attempt["insertions"] and attempt["clipboard_matches_final"]
                               and state["delivery"] == "copied_not_pasted")
                await main.eval("window.murmurMain.updateSetting('autoCopy',false)")
            else:
                delivery_ok = (len(attempt["insertions"]) == 1 and attempt["text"] == final
                               and attempt["clipboard_restored"])
        recovery = await recover(label)
        ok = history_ok and delivery_ok and delivered(recovery)
        save(label, "PASS" if ok else "FAIL", fault_insertions=len(attempt["insertions"]),
             recovery_insertions=recovery["insertion_count"], old_history_preserved=kept,
             final_count=len(state["finals"]), history_delta_matches_final=bool(history_ok),
             clipboard_matches_final=attempt["clipboard_matches_final"], delivery=state["delivery"],
             recovery_delivered=bool(delivered(recovery)))

    async def end_fake_track():
        label = "mic-lost"
        injected = False
        try:
            async with app_session(root, install, quick, candidate_commit=candidate_commit,
                                   label=label) as (main, _, owner, _, _):
                before = await history(main)
                async with overlay_observer(main, install) as overlay:
                    await overlay.eval("""(() => {
                      const devices = navigator.mediaDevices;
                      const open = devices.getUserMedia.bind(devices);
                      devices.getUserMedia = async constraints => {
                        const stream = await open(constraints);
                        window.eveQaFakeTrack = stream.getAudioTracks()[0];
                        return stream;
                      };
                      return true;
                    })()""")
                    await desktop.send("reset")
                    await desktop.send("key", mode="quick")
                    await poll(lambda: overlay.eval("window.eveQaFakeTrack?.readyState"),
                               lambda state: state == "live", 8)
                    await asyncio.sleep(2)
                    injected = await overlay.eval("""(() => {
                      const track = window.eveQaFakeTrack;
                      track.stop();
                      track.dispatchEvent(new Event('ended'));
                      return track.readyState === 'ended';
                    })()""")
                if not injected:
                    raise FixtureUnavailable("fake-track-did-not-end")
                await poll(lambda: recording(main), lambda state: state["state"] == "idle", 35)
                await wait_health(owner["port"], "cpu", MODEL, 20)
                after = await history(main)
                attempt = await desktop.send("read")
                state = await main.eval("window.eveQaState")
                kept = all(after.get(key) == value for key, value in before.items())
            recovery = await recover(label)
            observed = (kept and len(after) - len(before) <= 1 and len(attempt["insertions"]) <= 1
                        and len(state["finals"]) <= 1 and delivered(recovery)
                        and recovery["history_before_sha256"] == history_digest(after))
            save(label, "PASS" if observed else "FAIL", track_ended=True,
                 fault_insertions=len(attempt["insertions"]), recovery_insertions=recovery["insertion_count"])
        except (FixtureUnavailable, TimeoutError, ConnectionClosed, RuntimeError) as error:
            save(label, "FAIL" if injected else "OPEN", observation=type(error).__name__,
                 track_ended=injected)

    silent_file = root / "silence.wav"
    with wave.open(str(silent_file), "wb") as wav:
        wav.setparams((1, 2, 16000, 0, "NONE", ""))
        wav.writeframes(b"\0" * 32000 * 6)
    for label, clip in (("silence", {**quick, "audio": silent_file}),
                        ("immediate-stop", quick), ("mic-unavailable", quick)):
        try:
            await microphone_scenario(label, clip, missing=label == "mic-unavailable")
        except (FixtureUnavailable, TimeoutError, ConnectionClosed, RuntimeError) as error:
            save(label, "OPEN", observation=type(error).__name__)

    await end_fake_track()
    for label in ("focus-safety", "busy"):
        try:
            await paste_safety(label)
        except (FixtureUnavailable, TimeoutError, ConnectionClosed, RuntimeError) as error:
            save(label, "OPEN", observation=type(error).__name__)

    # Use a task-private canary taken from the public reference. Both the
    # reference and the recognized five-word spans are scanned in memory.
    for trace in (False, True):
        label = "canary-on" if trace else "canary-off"
        try:
            async with app_session(root, install, quick, candidate_commit=candidate_commit,
                                   trace=trace, label=label) as session:
                main, process, _, stdout, stderr = session
                record, _ = await capture(main, process, desktop, stdout, quick, use_trace=trace)
                state = await main.eval("window.eveQaState")
                health_logs = await main.eval("window.murmurMain.getServerLogs()")
                logs = [stdout.read_text(encoding="utf-8", errors="replace"),
                        stderr.read_text(encoding="utf-8", errors="replace"),
                        json.dumps(health_logs, ensure_ascii=False)]
                words = normalize_text(state["finals"][0] if state["finals"] else "").split()
                anchors = {" ".join(words[index:index + 5]) for index in range(len(words) - 4)}
                anchors.add(normalize_text(quick["reference"]))
                hits = sum(anchor in normalize_text(log) for anchor in anchors for log in logs)
                traced = any("B4_PERF" in log for log in logs)
                observed = delivered(record) and len(words) >= 5
                status = "OPEN"
                if hits:
                    status = "FAIL"
                elif observed:
                    status = "PASS" if traced == trace else "FAIL"
                save(label, status,
                     matches=hits, trace_observed=traced, canary_inserted=observed)
        except (FixtureUnavailable, TimeoutError, ConnectionClosed, RuntimeError) as error:
            if not scenarios.get(label, {}).get("matches"):
                save(label, "OPEN", observation=type(error).__name__)

    for mode, phase in ((mode, phase) for mode in ("quick", "long") for phase in ("capture", "final")):
        label = f"crash-{mode}-{phase}"
        injected = False
        try:
            async with app_session(root, install, quick, candidate_commit=candidate_commit,
                                   label=label) as (main, process, owner, _, _):
                before = await history(main)
                await desktop.send("reset")
                await desktop.send("key", mode=mode)
                await poll(lambda: recording(main), lambda state: state["state"] in LISTENING, 5)
                if phase == "final":
                    await asyncio.sleep(2)
                    await desktop.send("key", mode=mode)
                    await poll(lambda: recording(main), lambda state: state["state"] == "processing", 3)
                kill_managed_server(process, owner)
                injected = True
                await poll(lambda: recording(main), lambda state: state["state"] == "idle", 15)
                after = await history(main)
                editor = await desktop.send("read")
                kept = all(after.get(key) == value for key, value in before.items())
            recovery = await recover(label)
            preserved = recovery["history_before_sha256"] == history_digest(after)
            ok = kept and preserved and len(editor["insertions"]) <= 1 and delivered(recovery)
            save(label, "PASS" if ok else "FAIL", history_before=len(before), history_after=len(after),
                 recovery_insertions=recovery["insertion_count"], fault_insertions=len(editor["insertions"]),
                 settled_history_preserved=preserved and kept)
        except (FixtureUnavailable, TimeoutError, ConnectionClosed, RuntimeError) as error:
            save(label, "FAIL" if injected else "OPEN", observation=type(error).__name__,
                 forced_exit_observed=injected)

    for phase in ("capture", "final"):
        label = f"cancel-{phase}"
        exit_facts = {}
        injected = False
        try:
            async with app_session(root, install, quick, candidate_commit=candidate_commit, label=label,
                                   exit_observation=exit_facts) as (main, _, _, _, _):
                before = await history(main)
                await desktop.send("reset")
                await desktop.send("key", mode="quick")
                await poll(lambda: recording(main), lambda state: state["state"] in LISTENING, 5)
                if phase == "final":
                    await asyncio.sleep(2)
                    await desktop.send("key", mode="quick")
                    await poll(lambda: recording(main), lambda state: state["state"] == "processing", 3)
                # Leaving the context requests graceful Browser.close, exercising
                # Eve's cancellation/quit disposition through relaunch.
                injected = True
            if exit_facts["exit_path"] == "force-stop-unverified":
                raise FixtureUnavailable("cancellation-force-stop-unverified")
            fault = await desktop.send("read")
            recovery = await recover(label, cancellation_baseline=before)
            history_facts = recovery["cancellation_history"]
            ok = history_facts["history_consistent"] and not fault["insertions"] and delivered(recovery)
            status = "OPEN"
            if exit_facts.get("close_request_sent"):
                status = "PASS" if ok and exit_facts.get("exit_path") == "graceful" else "FAIL"
            save(label, status,
                 history_before=len(before), fault_insertions=len(fault["insertions"]),
                 recovery_insertions=recovery["insertion_count"], cancellation_phase_reached=injected,
                 **history_facts, **exit_facts)
        except FIXTURE_ERRORS as error:
            failed_exit = exit_facts.get("exit_path") in CANCELLATION_FAILURE_PATHS
            status = "FAIL" if injected and exit_facts.get("close_request_sent") and failed_exit else "OPEN"
            save(label, status, observation=fixture_reason(error), cancellation_phase_reached=injected, **exit_facts)

    for label in ("socket-abort", "health-reload", "model-unavailable"):
        try:
            missing = label == "model-unavailable"
            async with app_session(root, install, quick, candidate_commit=candidate_commit,
                                   label=label, wait_for_model=not missing,
                                   offline_cache=root / "missing-model" if missing else None
                                   ) as (main, _, owner, _, _):
                port = owner["port"]
                before = await history(main)
                if label == "socket-abort":
                    facts = await abrupt_socket(port, root / "runtime-temp")
                    ok = facts["scratch_entries_unchanged"] and psutil.pid_exists(owner["pid"])
                elif missing:
                    await poll(lambda port=port: http(port, "/health"), lambda health: health and
                               health.get("engine", {}).get("status") == "error", 45)
                    await desktop.send("reset")
                    await desktop.send("key", mode="quick")
                    await poll(lambda: recording(main), lambda state: not state["isRecording"], 10)
                    await asyncio.sleep(1)
                    after = await history(main)
                    editor = await desktop.send("read")
                    ok = before == after and not editor["insertions"]
                    facts = {"offline_empty_cache": True, "fault_insertions": len(editor["insertions"])}
                else:
                    for model in ("tiny", MODEL):
                        response = await main.eval(
                            f"window.murmurMain.updateServerSettings({json.dumps({'whisper_model': model})})"
                        )
                        if not response:
                            raise FixtureUnavailable("settings-save-unobserved")
                        await wait_health(port, "cpu", model, 720)
                    ok = True
                    facts = {"startup_healthy": True, "reload_ready_count": 2}
            recovery = await recover(label)
            kept = recovery["history_before_sha256"] == history_digest(before)
            save(label, "PASS" if ok and kept and delivered(recovery) else "FAIL",
                 recovery_insertions=recovery["insertion_count"], settled_history_preserved=kept, **facts)
        except (FixtureUnavailable, TimeoutError, ConnectionClosed, RuntimeError) as error:
            save(label, "OPEN", observation=type(error).__name__)


async def hosted_replay(root, install, clips, evidence, output, audit):
    server = install / "resources/server"
    env = runtime_environment(root)
    pid_file = root / "replay.pid"
    env.update({
        "PYTHONPATH": str(server / ".venv/Lib/site-packages"), "PYTHONUTF8": "1",
        "MURMUR_APP_BUILD_ID": "0.9.0-beta.1",
        "MURMUR_HOST": "127.0.0.1", "MURMUR_PORT": "0",
        "MURMUR_PID_FILE": str(pid_file), "MURMUR_SETTINGS_FILE": str(root / "replay-settings.json"),
        "MURMUR_WHISPER_MODEL": MODEL,
    })
    evidence["method"] = "retained-cpu-replay"
    write_evidence(output, evidence)
    process = None
    try:
        try:
            process = start_process([str(server / ".runtime/python.exe"), str(server / "src/main.py")],
                                    server, env, root / "replay.out.log", root / "replay.err.log")

            async def replay_owner():
                exit_code = process.poll()
                if exit_code is not None:
                    evidence["replay_startup_exit_code"] = exit_code
                    raise FixtureUnavailable("bundled-replay-server-exited")
                return json.loads(pid_file.read_text(encoding="utf-8")) if pid_file.exists() else None

            owner = await poll(replay_owner, bool, 30)
            if owner["pid"] != process.pid:
                raise FixtureUnavailable("replay-server-pid-mismatch")
            owned = psutil.Process(process.pid)
            await wait_health(owner["port"], "cpu", MODEL, 720)
            if not await asyncio.to_thread(has_loopback_listener, owned, owner["port"]):
                raise FixtureUnavailable("replay-server-listener-mismatch")
        except (*FIXTURE_ERRORS, psutil.Error) as error:
            evidence["replay_startup_gap"] = fixture_reason(error)
            write_evidence(output, evidence)
            return
        await run_replay(owner["port"], owned, clips, evidence, output, audit)
    finally:
        if process is not None:
            stop_owned_tree(process)


async def observe_warmup(root, install, desktop, clip, evidence, output, label, control_key):
    async with app_session(root, install, clip, candidate_commit=evidence["candidate"]["commit"],
                           label=label) as (main, process, _, log, _):
        app_ready_at = time.perf_counter()
        await desktop.send("reset")
        probe = await desktop.send("probe-paste")
        await asyncio.sleep(.3)
        control = await desktop.send("read")
        evidence[control_key] = (
            probe and len(control["insertions"]) == 1 and control["clipboard_restored"]
            and text_hash(control["text"]) == text_hash("EVE QA CLIPBOARD SEED")
        )
        write_evidence(output, evidence)
        record, _ = await capture(main, process, desktop, log, clip, app_ready_at=app_ready_at)
        return record


def validate_warmup_capture(record):
    if record["final_count"] != 1 or record.get("empty") is not False or not record["history_correct"]:
        raise FixtureUnavailable("warmup-packaged-capture-unavailable")


def smoke_delivery_issue(record, native_control):
    if record["failed"] or record.get("insertion_count") != 1 or not record.get("insert_matches_final"):
        if not native_control:
            return "warmup-native-editor-control-unobserved"
        if record["delivery"] == "paste_skipped" and not record["paste_helper_request_observed"]:
            return "warmup-paste-skipped-before-helper"
        return "warmup-editor-insertion-unobserved"
    if not record["clipboard_restored"]:
        return "warmup-clipboard-not-restored"
    if record["stop_to_insert_ms"] is None:
        if record["editor_stop_key_observed"]:
            return "warmup-editor-insertion-timing-unobserved"
        return "warmup-editor-stop-key-unobserved"
    return None


async def run(args):
    root, install = args.root.resolve(), args.install.resolve()
    candidate = args.candidate
    candidate_commit = candidate["commit"]
    require_warmup_delivery = args.smoke or candidate_commit != LEGACY_PASTE_READINESS_COMMIT
    runner_temp = Path(os.environ["RUNNER_TEMP"]).resolve()
    if (root == runner_temp or not root.is_relative_to(runner_temp)
            or install == root or not install.is_relative_to(root)):
        raise FixtureUnavailable("invalid-hosted-scratch")
    (root / "runtime-temp").mkdir()
    clips = load_clips(args.manifest, args.config, smoke=args.smoke)
    audit = None
    if args.entity_audit and not args.smoke:
        from scripts.sim_acceptance.entity_audit import EntityAudit

        audit = EntityAudit(args.entity_audit, args.config, candidate)
    evidence = {
        "candidate": candidate, "config": args.config, "method": "packaged-editor",
        "model": MODEL, "device": "cpu", "trials": [], "resources": {},
        "robustness": {}, "hosted_run_id": os.environ["GITHUB_RUN_ID"],
        "harness_commit": os.environ["GITHUB_SHA"], "smoke_only": args.smoke,
        "corpus_manifest_sha256": hashlib.sha256(args.manifest.read_bytes()).hexdigest(),
    }
    write_evidence(args.output, evidence)
    editor_process = await asyncio.create_subprocess_exec(
        sys.executable, str(HERE / "desktop.py"), stdin=asyncio.subprocess.PIPE,
        stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.DEVNULL, creationflags=NO_WINDOW,
    )
    desktop = Desktop(editor_process)
    try:
        interrupted_bytes = None
        if args.config == "close-quiet" and not args.smoke:
            try:
                interrupted_bytes = await interrupt_download(root, install, clips[0], candidate_commit=candidate_commit)
            except (FixtureUnavailable, TimeoutError, ConnectionClosed, RuntimeError) as error:
                evidence["robustness"]["tls-retry"] = {
                    "status": "OPEN", "observation": type(error).__name__,
                }
                write_evidence(args.output, evidence)
        try:
            native_control = "runner_editor_control_paste_observed"
            warmup = await observe_warmup(root, install, desktop, clips[0], evidence,
                                          args.output, "warmup", native_control)
            evidence["warmup"] = warmup
            write_evidence(args.output, evidence)
            validate_warmup_capture(warmup)
            if require_warmup_delivery:
                issue = smoke_delivery_issue(warmup, evidence[native_control])
                if (candidate_commit == LEGACY_PASTE_READINESS_COMMIT
                        and issue == "warmup-paste-skipped-before-helper"):
                    print(f"Hosted smoke [{issue}]. Rechecking after one relaunch.", flush=True)
                    retry_control = "smoke_retry_control_paste_observed"
                    retry = await observe_warmup(root, install, desktop, clips[0], evidence,
                                                 args.output, "smoke-relaunch", retry_control)
                    evidence["smoke_retry"] = retry
                    write_evidence(args.output, evidence)
                    validate_warmup_capture(retry)
                    issue = smoke_delivery_issue(retry, evidence[retry_control])
                if issue is not None:
                    raise FixtureUnavailable(issue)
            if interrupted_bytes and not warmup["failed"] and smoke_delivery_issue(warmup, True) is None:
                evidence["robustness"]["tls-retry"] = {
                    "status": "PASS",
                    "method": "process interrupted during HTTPS model preparation",
                    "bytes_received_before_interrupt": interrupted_bytes,
                    "recovery_insertions": warmup["insertion_count"],
                }
                write_evidence(args.output, evidence)
        except FIXTURE_ERRORS as error:
            reason = fixture_reason(error)
            evidence["app_fixture_gap"] = reason
            write_evidence(args.output, evidence)
            if require_warmup_delivery:
                raise
            print(f"Packaged editor fixture unavailable [{reason}]. Running bundled replay.", flush=True)
            await hosted_replay(root, install, clips, evidence, args.output, audit)
            return
        if args.smoke:
            return
        for clip in clips:
            try:
                async with app_session(root, install, clip, candidate_commit=candidate_commit) as (main, process, owner, log, _):
                    trial, resources = await capture(main, process, desktop, log, clip,
                                                     time_idle=clip["mode"] == "long", audit=audit,
                                                     server_identity=owner["identity"])
                    evidence["resources"].update(resources)
            except FIXTURE_ERRORS as error:
                reason = fixture_reason(error)
                print(f"{args.config} {clip['id']}: fixture unavailable [{reason}]", flush=True)
                trial = trial_record(clip, None, output_observed=False, fixture_gap=reason)
            evidence["trials"].append(trial)
            write_evidence(args.output, evidence)
            print(f"{args.config} {clip['id']}: observed={trial['output_observed']}", flush=True)
        if args.config == "close-quiet":
            observed = [evidence["warmup"], *evidence["trials"]]
            complete = all(row.get("history_before_sha256") and row.get("history_after_sha256")
                           for row in observed)
            if complete:
                contiguous = all(before["history_after_sha256"] == after["history_before_sha256"]
                                 for before, after in pairwise(observed))
                evidence["robustness"]["history"] = {
                    "status": "PASS" if contiguous and all(row["history_correct"] for row in observed) else "FAIL",
                    "observed_launches": len(observed),
                }
                write_evidence(args.output, evidence)
            await robustness(root, install, desktop, clips[0], evidence, args.output)
    finally:
        if editor_process.returncode is None:
            editor_process.kill()
        await editor_process.wait()
        try:
            write_helper_startup_log(root)
        except OSError:
            print("Sanitized paste helper startup log unavailable.", flush=True)


def main():
    if (os.name != "nt" or os.environ.get("GITHUB_ACTIONS") != "true"
            or os.environ.get("RUNNER_ENVIRONMENT") != "github-hosted"
            or os.environ.get("GITHUB_EVENT_NAME") not in {"workflow_dispatch", "pull_request"}
            or os.environ.get("GITHUB_REPOSITORY") != "burntcookiedough/eve-windows-dictation"):
        raise SystemExit("Packaged acceptance requires the repository's disposable hosted Windows runner")
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--root", type=Path, required=True)
    parser.add_argument("--install", type=Path, required=True)
    parser.add_argument("--candidate", type=json.loads, required=True, help="Verified candidate identity from the install step")
    parser.add_argument("--manifest", type=Path, required=True)
    parser.add_argument("--config", required=True)
    parser.add_argument("--output", type=Path, required=True)
    parser.add_argument("--smoke", action="store_true")
    parser.add_argument("--entity-audit", type=Path)
    try:
        asyncio.run(run(parser.parse_args()))
    except Exception as error:  # noqa: BLE001 - raw exceptions may disclose speech or machine paths
        # Raw errors can contain path, transport payload or transcript data.
        print(f"Packaged acceptance stopped [{fixture_reason(error)}].", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
