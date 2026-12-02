"""Unit tests for site media capture helpers (without launching Electron)."""
from __future__ import annotations

import argparse
import asyncio
import base64
import contextlib
import ctypes
import json
import os
import re
import subprocess
import tempfile
import unittest
import wave
from io import BytesIO
from pathlib import Path
from unittest import mock

from PIL import Image, ImageDraw

from scripts.sim_acceptance import capture_site_media as media
from scripts.sim_acceptance.score import trial_record


class CaptureSiteMediaTests(unittest.TestCase):
    def test_capture_geometry_frames_editor_and_pill_within_screen_with_even_dimensions(self):
        for screen, work in (
            ((1024, 768), (0, 0, 1024, 728)),
            ((1920, 1080), (0, 0, 1920, 1040)),
        ):
            with self.subTest(screen=screen):
                geom = media.compute_capture_geometry(screen, work)
                ex, ey, ew, eh = geom["editor"]
                px, py, pw, ph = geom["pill"]
                cx, cy, cw, ch = geom["capture"]

                self.assertEqual(cw % 2, 0)
                self.assertEqual(ch % 2, 0)
                self.assertGreaterEqual(cx, 0)
                self.assertGreaterEqual(cy, 0)
                self.assertLessEqual(cx + cw, screen[0])
                self.assertLessEqual(cy + ch, screen[1])
                self.assertLess(ey + eh, py)
                self.assertGreaterEqual(ex, cx)
                self.assertLessEqual(ex + ew, cx + cw)
                self.assertGreaterEqual(px, cx)
                self.assertLessEqual(px + pw, cx + cw)
                self.assertGreaterEqual(ey, cy)
                self.assertLessEqual(py + ph, cy + ch)
                if screen[0] == 1024:
                    self.assertGreaterEqual(cx, 96)

    def test_synthetic_clips_avoid_homophones(self):
        forbidden = re.compile(r"\b(right|write|disk|disc)\b", re.IGNORECASE)
        for clip in media.SYNTHETIC_CLIPS:
            self.assertIsNone(forbidden.search(clip["text"]), msg=clip["id"])

    def test_collect_notepad_paste_diagnostics_extracts_reason_and_redacts_paths(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            stdout = root / "demo.out.log"
            stderr = root / "demo.err.log"
            perf = {
                "status": "complete",
                "pastePreDispatchReason": "native_foreground_changed",
                "hotkeyToStopAcceptedMs": 42,
                "main": {"pasteHelperRequestSentAt": 100.0, "pasteHelperResponseAt": 120.0},
            }
            stdout.write_text(
                f'12:00:00 B4_PERF trace="{json.dumps(perf)}"\n'
                r'12:00:01 Paste skipped C:\Users\alice\AppData\Local\Temp\paste.ps1' + "\n",
                encoding="utf-8",
            )
            stderr.write_text("", encoding="utf-8")
            diag = media.collect_notepad_paste_diagnostics(
                stdout,
                stderr,
                {"finals": ["Hello."], "delivery": "saved"},
                {"window_class": "Notepad"},
            )
            self.assertEqual(diag["delivery"], "saved")
            self.assertEqual(diag["b4_perf"]["pastePreDispatchReason"], "native_foreground_changed")
            self.assertEqual(diag["paste_abort_code"], "21 (ForegroundChanged)")
            self.assertFalse(any("alice" in line for line in diag["helper_log_lines"]))

    def test_reset_eve_profile_clears_history_and_preserves_hf_cache(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            hf_file = root / "hf" / "hub" / "model.bin"
            hf_file.parent.mkdir(parents=True, exist_ok=True)
            hf_file.write_bytes(b"ok")
            old_db = root / "profile" / "Eve" / "history.db"
            old_db.parent.mkdir(parents=True, exist_ok=True)
            old_db.write_bytes(b"stale")
            profile = media.reset_eve_profile(root)
            self.assertFalse(old_db.exists())
            self.assertTrue((profile / "settings.json").exists())
            self.assertTrue(hf_file.exists())

    def test_reset_eve_profile_retries_transient_error_and_aborts_if_profile_remains(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            old_db = root / "profile" / "Eve" / "history.db"
            old_db.parent.mkdir(parents=True, exist_ok=True)
            old_db.write_bytes(b"stale")
            real_rmtree = media.shutil.rmtree
            attempts = 0

            def flaky_rmtree(path, *args, **kwargs):
                nonlocal attempts
                attempts += 1
                if attempts == 1:
                    raise PermissionError("locked")
                return real_rmtree(path, *args, **kwargs)

            with (
                mock.patch.object(media.shutil, "rmtree", side_effect=flaky_rmtree),
                mock.patch.object(media.time, "sleep"),
            ):
                profile = media.reset_eve_profile(root)
            self.assertEqual(attempts, 2)
            self.assertFalse(old_db.exists())
            self.assertTrue((profile / "settings.json").exists())

            old_db.write_bytes(b"locked-forever")
            with (
                mock.patch.object(media.shutil, "rmtree", side_effect=PermissionError("still locked")),
                mock.patch.object(media.time, "sleep"),
                self.assertRaisesRegex(media.MediaCaptureError, "Could not reset Eve profile directory"),
            ):
                media.reset_eve_profile(root)

    def test_read_notepad_text_uses_send_message_timeout_and_distinguishes_empty_from_timeout(self):
        helper = media.Win32DesktopHelper.__new__(media.Win32DesktopHelper)

        class FakeUser32:
            def __init__(self, *, edit_hwnd: int, timeout_on: int | None = None, text: str = "") -> None:
                self.edit_hwnd = edit_hwnd
                self.timeout_on = timeout_on
                self.text = text
                self.calls: list[tuple[int, int, int]] = []

            def FindWindowExW(self, _hwnd, _after, _cls, _title):
                return self.edit_hwnd

            def SendMessageTimeoutW(self, _hwnd, msg, _wparam, lparam, flags, timeout_ms, result_ptr):
                self.calls.append((msg, flags, timeout_ms))
                if self.timeout_on == msg:
                    return 0
                if msg == media.WM_GETTEXTLENGTH:
                    ctypes.c_size_t.from_address(ctypes.addressof(result_ptr._obj)).value = len(self.text)
                elif msg == media.WM_GETTEXT and self.text:
                    buf = (ctypes.c_wchar * (len(self.text) + 1)).from_address(lparam)
                    for i, ch in enumerate(self.text):
                        buf[i] = ch
                    buf[len(self.text)] = "\0"
                return 1

        helper.user32 = FakeUser32(edit_hwnd=0)
        self.assertIsNone(helper.read_notepad_text(123))

        responsive_empty = FakeUser32(edit_hwnd=456, text="")
        helper.user32 = responsive_empty
        self.assertEqual(helper.read_notepad_text(123), "")
        self.assertEqual(
            responsive_empty.calls,
            [
                (media.WM_GETTEXTLENGTH, media.SMTO_ABORTIFHUNG, media.NOTEPAD_READ_TIMEOUT_MS),
                (media.WM_GETTEXT, media.SMTO_ABORTIFHUNG, media.NOTEPAD_READ_TIMEOUT_MS),
            ],
        )

        helper.user32 = FakeUser32(edit_hwnd=456, timeout_on=media.WM_GETTEXTLENGTH)
        with self.assertRaisesRegex(media.MediaCaptureError, "timed out"):
            helper.read_notepad_text(123)

        helper.user32 = FakeUser32(edit_hwnd=456, timeout_on=media.WM_GETTEXT, text="hi")
        with self.assertRaisesRegex(media.MediaCaptureError, "timed out"):
            helper.read_notepad_text(123)

    def test_pad_wav_silence_preserves_pcm_format_and_extends_duration(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            src = root / "src.wav"
            dst = root / "dst.wav"
            with wave.open(str(src), "wb") as wav:
                wav.setparams((1, 2, 16000, 0, "NONE", ""))
                wav.writeframes(b"\x01\x00" * 16000)

            duration = media.pad_wav_silence(src, dst, leading_s=0.5, trailing_s=1.0)
            self.assertAlmostEqual(duration, 2.5, places=3)
            with wave.open(str(dst), "rb") as out:
                self.assertEqual(out.getnchannels(), 1)
                self.assertEqual(out.getsampwidth(), 2)
                self.assertEqual(out.getframerate(), 16000)
                self.assertEqual(out.getnframes(), 40000)

    def test_verify_single_insertion_requires_exact_single_match(self):
        expected = "Eve turns your voice into text on your own computer."
        self.assertTrue(media.verify_single_insertion(f"  {expected}\r\n", expected))
        self.assertFalse(media.verify_single_insertion("", expected))
        self.assertFalse(media.verify_single_insertion(f"{expected} {expected}", expected))
        self.assertFalse(media.verify_single_insertion(expected, None))

    def test_build_screenshot_settings_sets_theme_and_default_hotkeys(self):
        light = media.build_screenshot_settings({"hotkey": {"keycode": 0x43}})
        self.assertEqual(light["appearance"], "light")
        self.assertFalse(light["checkForUpdates"])
        self.assertTrue(light["appendPeriod"])
        self.assertTrue(light["holdToTalk"])
        self.assertEqual(light["hotkey"], media.DEFAULT_QUICK_HOTKEY)
        self.assertEqual(light["longHotkey"], media.DEFAULT_LONG_HOTKEY)
        self.assertEqual(light["delivery"], "paste_keep_clipboard")

        dark = media.build_screenshot_settings(appearance="dark")
        self.assertEqual(dark["appearance"], "dark")
        with self.assertRaises(ValueError):
            media.build_screenshot_settings(appearance="sepia")

    def test_compose_hero_image_outputs_2400x1370_png_for_light_and_dark(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            inputs = []
            for name, color in (("insights.png", (244, 244, 242)), ("home.png", (240, 240, 238)), ("history.png", (248, 248, 246))):
                p = root / name
                Image.new("RGB", (1200, 1800), color).save(p, format="PNG")
                inputs.append(p)
            hero = root / "eve-hero.png"
            media.compose_hero_image(inputs[0], inputs[1], inputs[2], hero)
            with Image.open(hero) as img:
                self.assertEqual(img.size, (2400, 1370))
                self.assertEqual(img.format, "PNG")
                self.assertEqual(img.getpixel((0, 0)), (235, 235, 232))

            dark_hero = root / "eve-hero-dark.png"
            media.compose_hero_image(inputs[0], inputs[1], inputs[2], dark_hero, theme="dark")
            with Image.open(dark_hero) as img:
                self.assertEqual(img.size, (2400, 1370))
                self.assertEqual(img.format, "PNG")
                self.assertEqual(img.getpixel((0, 0)), (10, 10, 10))

    def test_write_demo_transcript_only_mentions_visible_open_pill_states(self):
        with tempfile.TemporaryDirectory() as tmp:
            txt = Path(tmp) / "eve-demo.txt"
            media.write_demo_transcript(txt, "Spoken sample.", "Observed sample.", "Windows Notepad")
            content = txt.read_text(encoding="utf-8").strip()
            self.assertNotIn("\n", content)
            self.assertIn("Windows Notepad", content)
            self.assertIn("Observed sample.", content)
            self.assertIn("Paste sent", content)
            self.assertIn("Transcribing", content)
            self.assertNotIn("Starting", content)
            self.assertNotIn("word count", content.lower())

            states = [
                {"phase": "starting", "label": "Starting", "open": "true", "atMs": 1000.0},
                {"phase": "live", "label": "0:00", "open": "true", "atMs": 1020.0},
                {"phase": "live", "label": "0:04", "open": "true", "atMs": 5020.0},
                {"phase": "live", "label": "0:05", "open": "false", "atMs": 5500.0},
                {"phase": "working", "label": "Transcribing", "open": "true", "atMs": 6000.0},
                {"phase": "done", "label": "Paste sent", "open": "true", "atMs": 7400.0},
                {"phase": "idle", "label": "Paste sent", "open": "false", "atMs": 8300.0},
            ]
            media.write_demo_transcript(txt, "Spoken sample.", "Observed sample.", "Windows Notepad", pill_states=states)
            observed = txt.read_text(encoding="utf-8").strip()
            self.assertNotIn("Starting", observed)
            self.assertNotIn("0:05", observed)
            self.assertIn("Transcribing", observed)
            self.assertIn("Paste sent", observed)

            sub_frame_working = [
                {"phase": "live", "label": "0:00", "open": "true", "atMs": 1000.0},
                {"phase": "working", "label": "Transcribing", "open": "true", "atMs": 2000.0},
                {"phase": "done", "label": "Paste sent", "open": "true", "atMs": 2040.0},
                {"phase": "idle", "label": "Paste sent", "open": "false", "atMs": 2940.0},
            ]
            media.write_demo_transcript(txt, "Spoken sample.", "Observed sample.", "Windows Notepad", pill_states=sub_frame_working)
            without_working = txt.read_text(encoding="utf-8").strip()
            self.assertNotIn("Transcribing", without_working)
            self.assertIn("Paste sent", without_working)

    def test_crop_overlay_pill_crops_tightly_and_rejects_opaque_or_empty_images(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            canvas = Image.new("RGBA", (1280, 224), (0, 0, 0, 0))
            draw = ImageDraw.Draw(canvas)
            draw.rounded_rectangle((420, 52, 860, 172), radius=60, fill=(12, 12, 14, 178))
            buf = BytesIO()
            canvas.save(buf, format="PNG")

            out_png = root / "eve-overlay.png"
            size = media.crop_overlay_pill(buf.getvalue(), out_png, padding=16)
            self.assertEqual(size[0] % 2, 0)
            self.assertEqual(size[1] % 2, 0)
            self.assertLess(size[0], 1280)
            with Image.open(out_png) as cropped:
                self.assertEqual(cropped.mode, "RGBA")
                self.assertEqual(cropped.getpixel((0, 0))[3], 0)

            opaque = Image.new("RGBA", (1280, 224), (255, 255, 255, 255))
            opaque_buf = BytesIO()
            opaque.save(opaque_buf, format="PNG")
            with self.assertRaisesRegex(media.MediaCaptureError, "not transparent"):
                media.crop_overlay_pill(opaque_buf.getvalue(), out_png)

            empty = Image.new("RGBA", (1280, 224), (0, 0, 0, 0))
            empty_buf = BytesIO()
            empty.save(empty_buf, format="PNG")
            with self.assertRaisesRegex(media.MediaCaptureError, "completely transparent"):
                media.crop_overlay_pill(empty_buf.getvalue(), out_png)

    def test_verify_home_streak_text_requires_singular_one_day(self):
        media.verify_home_streak_text({"num": "1", "unit": "day", "bodyText": "Streak 1 day"})
        with self.assertRaisesRegex(media.MediaCaptureError, "Expected Home Streak"):
            media.verify_home_streak_text({"num": "1", "unit": "days", "bodyText": "Streak 1 days"})
        with self.assertRaisesRegex(media.MediaCaptureError, "1 days"):
            media.verify_home_streak_text({"num": "1", "unit": "day", "bodyText": "Streak 1 days"})
        with self.assertRaisesRegex(media.MediaCaptureError, "missing or still loading"):
            media.verify_home_streak_text(None)

    def test_set_app_appearance_prefers_settings_ui_toggle_and_falls_back_to_ipc(self):
        class FakeMain:
            def __init__(self, click_result: bool) -> None:
                self.click_result = click_result
                self.expressions: list[str] = []

            async def eval(self, expr: str):
                self.expressions.append(expr)
                if "querySelectorAll" in expr:
                    return self.click_result
                return None

        ui_main = FakeMain(click_result=True)
        asyncio.run(media.set_app_appearance(ui_main, "dark"))
        self.assertEqual(len(ui_main.expressions), 1)

        ipc_main = FakeMain(click_result=False)
        asyncio.run(media.set_app_appearance(ipc_main, "dark"))
        self.assertEqual(len(ipc_main.expressions), 2)
        self.assertIn("updateSetting('appearance', \"dark\")", ipc_main.expressions[1])

    def test_build_postprocess_command_uses_single_filter_complex_without_vf(self):
        cmd = media.build_postprocess_command(Path("raw.mkv"), Path("tts.wav"), -50, Path("out.mp4"))
        self.assertIn("-filter_complex", cmd)
        self.assertNotIn("-vf", cmd)
        fc = cmd[cmd.index("-filter_complex") + 1]
        self.assertIn("[0:v]scale='min(960,iw)':-2", fc)
        self.assertIn("[1:a]adelay=0:all=1,apad[aud]", fc)

    def test_build_clip_metadata_satisfies_hosted_capture_trial_record(self):
        with tempfile.TemporaryDirectory() as tmp:
            wav_path = Path(tmp) / "seed.wav"
            wav_path.write_bytes(b"RIFFdemo")
            clip = media.build_clip_metadata(media.SYNTHETIC_CLIPS[1], wav_path, 3.2)
            record = trial_record(clip, "Draft a short update for the team.")
            self.assertEqual(record["id"], "seed-1")
            self.assertEqual(record["audio_sha256"], clip["sha256"])
            self.assertEqual(record["duration_s"], 3.2)

    def test_run_ffmpeg_checked_passes_timeout_and_raises_on_timeout(self):
        with mock.patch.object(
            media.subprocess,
            "run",
            side_effect=subprocess.TimeoutExpired(cmd=["ffmpeg"], timeout=12),
        ) as run_mock:
            with self.assertRaisesRegex(media.MediaCaptureError, "timed out after 12s"):
                media._run_ffmpeg_checked(["ffmpeg", "-version"], "ffmpeg postprocess", timeout_s=12)
            self.assertEqual(run_mock.call_args.kwargs["timeout"], 12)

    def test_capture_gdigrab_recording_stops_with_q_and_kills_on_wait_timeout(self):
        class FakeStdin:
            def __init__(self) -> None:
                self.writes: list[bytes] = []
                self.flushed = False
                self.closed = False

            def write(self, data: bytes) -> int:
                self.writes.append(data)
                return len(data)

            def flush(self) -> None:
                self.flushed = True

            def close(self) -> None:
                self.closed = True

        class FakeProc:
            def __init__(self, *, time_out_wait: bool) -> None:
                self.stdin = FakeStdin()
                self.returncode = 0
                self.killed = False
                self.wait_calls: list[int | None] = []
                self._time_out_wait = time_out_wait

            def poll(self):
                return None

            def wait(self, timeout=None):
                self.wait_calls.append(timeout)
                if self._time_out_wait and len(self.wait_calls) == 1:
                    raise subprocess.TimeoutExpired(cmd="ffmpeg", timeout=timeout or 15)
                return self.returncode

            def kill(self) -> None:
                self.killed = True
                self.returncode = 1

        with tempfile.TemporaryDirectory() as tmp:
            raw_video = Path(tmp) / "demo.mkv"
            timeline: list[str] = []

            async def fake_drive() -> float:
                timeline.append("drive")
                raw_video.write_bytes(b"video")
                await asyncio.sleep(0.05)
                return media.time.perf_counter()

            graceful = FakeProc(time_out_wait=False)

            def fake_popen(_cmd, **kwargs):
                stderr = kwargs.get("stderr")
                if stderr is not None:
                    timeline.append("frame_ready")
                    stderr.write(b"Press [q] to stop\rframe=    1 fps= 30.0")
                    stderr.flush()
                return next_proc[0]

            next_proc = [graceful]
            with mock.patch.object(media.subprocess, "Popen", side_effect=fake_popen):
                delay_ms = asyncio.run(media._capture_gdigrab_recording(raw_video, (10, 20, 800, 500), fake_drive))
            self.assertGreaterEqual(delay_ms, 30)
            self.assertLess(delay_ms, 1000)
            self.assertEqual(timeline, ["frame_ready", "drive"])
            self.assertEqual(graceful.stdin.writes, [b"q"])
            self.assertTrue(graceful.stdin.flushed)
            self.assertTrue(graceful.stdin.closed)
            self.assertFalse(graceful.killed)
            self.assertEqual(graceful.wait_calls, [15])

            hung = FakeProc(time_out_wait=True)
            next_proc[0] = hung
            with (
                mock.patch.object(media.subprocess, "Popen", side_effect=fake_popen),
                self.assertRaisesRegex(media.MediaCaptureError, "ffmpeg gdigrab exited 1"),
            ):
                asyncio.run(media._capture_gdigrab_recording(raw_video, (10, 20, 800, 500), fake_drive))
            self.assertEqual(hung.stdin.writes, [b"q"])
            self.assertTrue(hung.killed)
            self.assertEqual(hung.wait_calls, [15, 5])

            unready = FakeProc(time_out_wait=False)
            with (
                mock.patch.object(media.subprocess, "Popen", return_value=unready),
                self.assertRaisesRegex(media.MediaCaptureError, "did not capture first frame"),
            ):
                asyncio.run(
                    media._capture_gdigrab_recording(
                        raw_video,
                        (10, 20, 800, 500),
                        fake_drive,
                        capture_ready_timeout_s=0.05,
                    )
                )

    def test_run_falls_back_to_desktop_editor_on_notepad_attempt_error(self):
        with tempfile.TemporaryDirectory() as tmp:
            runner_temp = Path(tmp)
            root = runner_temp / "job"
            install = root / "install"
            out_dir = root / "out"
            install.mkdir(parents=True)

            diag = {"delivery": "saved", "b4_perf": {"pastePreDispatchReason": "clipboard_sequence_unavailable"}}
            fallback_result = {"target": "desktop-editor", "observed_text": "Eve.", "capture_rect": [0, 0, 800, 500]}
            calls: list[str] = []

            def fake_reset(path: Path) -> Path:
                calls.append("reset")
                return path / "profile" / "Eve"

            async def fake_notepad(*_args, **_kwargs):
                calls.append("notepad")
                raise media.NotepadAttemptError("notepad-insertion-mismatch", diag)

            async def fake_fallback(*_args, **_kwargs):
                calls.append("fallback")
                return dict(fallback_result)

            async def fake_overlay(*_args, **_kwargs):
                calls.append("overlay")
                return {"file": "eve-overlay.png", "size": [480, 160], "bytes": 1234, "label": "Paste sent"}

            async def fake_seed(_root, _install, clips):
                calls.append(f"seed:{len(clips)}")
                return [c["text"] for c in clips]

            async def fake_screenshots(*_args, **_kwargs):
                calls.append("screenshots")
                return {"home": {"file": "eve-home.png"}}

            args = argparse.Namespace(root=root, install=install, out_dir=out_dir)
            with (
                mock.patch.dict(os.environ, {"RUNNER_TEMP": str(runner_temp), "VERIFIED_VERSION": "0.9.0-beta.3"}),
                mock.patch.object(media, "synthesize_tts_wav", return_value=2.0),
                mock.patch.object(media, "build_clip_metadata", side_effect=lambda item, wav, dur: {**item, "audio": str(wav), "duration_s": dur}),
                mock.patch.object(media, "Win32DesktopHelper", return_value=mock.Mock()),
                mock.patch.object(media, "reset_eve_profile", side_effect=fake_reset),
                mock.patch.object(media, "record_demo_with_notepad", side_effect=fake_notepad),
                mock.patch.object(media, "record_demo_with_fallback_editor", side_effect=fake_fallback),
                mock.patch.object(media, "capture_overlay_pill", side_effect=fake_overlay),
                mock.patch.object(media, "seed_history", side_effect=fake_seed),
                mock.patch.object(media, "capture_screenshots", side_effect=fake_screenshots),
            ):
                asyncio.run(media.run(args))

            self.assertEqual(calls, ["reset", "notepad", "fallback", "reset", "overlay", "reset", "seed:5", "screenshots"])
            manifest = json.loads((out_dir / "capture-manifest.json").read_text(encoding="utf-8"))
            self.assertEqual(manifest["demo"]["target"], "desktop-editor")
            self.assertEqual(manifest["demo"]["notepad_fallback_reason"], "notepad-insertion-mismatch")
            self.assertEqual(manifest["demo"]["notepad_diagnostics"], diag)
            self.assertEqual(manifest["seeded_count"], 5)
            self.assertEqual(manifest["screenshots"]["overlay"]["file"], "eve-overlay.png")

    def test_cdp_murmur_main_calls_exist_in_preload(self):
        repo_root = Path(__file__).resolve().parents[2]
        preload_text = (repo_root / "app" / "src" / "main" / "preload" / "main.ts").read_text(encoding="utf-8")
        api_match = re.search(r"const murmurMainAPI = \{(.*?)\n\};", preload_text, re.DOTALL)
        self.assertIsNotNone(api_match)
        exposed_methods = set(re.findall(r"^  ([A-Za-z0-9_]+):", api_match.group(1), re.MULTILINE))

        script_paths = [
            *sorted((repo_root / "scripts" / "sim_acceptance").glob("*.py")),
            *sorted((repo_root / "scripts").glob("*.mjs")),
        ]
        for script_path in script_paths:
            text = script_path.read_text(encoding="utf-8")
            called = set(re.findall(r"window\.murmurMain\??\.([A-Za-z0-9_]+)", text))
            missing = sorted(called - exposed_methods)
            self.assertEqual(missing, [], msg=f"{script_path.relative_to(repo_root)} calls missing murmurMain methods: {missing}")

    def test_capture_overlay_pill_hides_main_window_via_window_close(self):
        evals: list[str] = []

        class FakeMain:
            async def eval(self, expr: str):
                evals.append(expr)
                return None

        class FakeOverlay:
            def __init__(self) -> None:
                self.read_calls = 0

            async def send(self, method: str, _params: dict | None = None):
                if method == "Page.captureScreenshot":
                    return {"data": base64.b64encode(b"fake-png").decode("ascii")}
                return {}

            async def eval(self, expr: str):
                if expr == media.OVERLAY_DONE_READ_JS:
                    self.read_calls += 1
                    return {"phase": "done", "open": "true", "label": "Paste sent", "elapsedSinceDoneMs": 300}
                return None

        class FakeDesktopProc:
            returncode = 0

            def kill(self) -> None:
                pass

            async def wait(self) -> int:
                return 0

        class FakeDesktop:
            def __init__(self, _proc) -> None:
                pass

            async def send(self, *_args, **_kwargs):
                return {}

        @contextlib.asynccontextmanager
        async def fake_app_session(*_args, **_kwargs):
            yield (FakeMain(), None, None, None, None)

        @contextlib.asynccontextmanager
        async def fake_overlay_observer(*_args, **_kwargs):
            yield FakeOverlay()

        async def fake_poll(_fn, _pred, _timeout):
            return {"state": "listening"}

        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            out_dir = root / "out"
            out_dir.mkdir()
            (out_dir / "eve-overlay.png").write_bytes(b"cropped")
            clip = {"id": "demo", "duration_s": 0.0}

            with (
                mock.patch.object(media.asyncio, "create_subprocess_exec", return_value=FakeDesktopProc()),
                mock.patch.object(media.asyncio, "sleep", return_value=None),
                mock.patch.object(media.hosted, "Desktop", FakeDesktop),
                mock.patch.object(media.hosted, "app_session", fake_app_session),
                mock.patch.object(media.hosted, "overlay_observer", fake_overlay_observer),
                mock.patch.object(media.hosted, "poll", fake_poll),
                mock.patch.object(media, "dismiss_launch_intro", return_value=None),
                mock.patch.object(media, "crop_overlay_pill", return_value=(480, 160)),
            ):
                result = asyncio.run(media.capture_overlay_pill(root, root / "install", clip, out_dir))

        self.assertEqual(result["file"], "eve-overlay.png")
        self.assertIn("window.close()", evals)
        self.assertFalse(any("closeWindow" in expr for expr in evals))


if __name__ == "__main__":
    unittest.main()
