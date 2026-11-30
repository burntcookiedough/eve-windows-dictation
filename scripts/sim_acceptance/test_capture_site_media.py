"""Unit tests for site media capture helpers (without launching Electron)."""
from __future__ import annotations

import json
import re
import tempfile
import unittest
import wave
from pathlib import Path

from PIL import Image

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

    def test_build_screenshot_settings_sets_light_theme_and_default_hotkeys(self):
        settings = media.build_screenshot_settings({"hotkey": {"keycode": 0x43}})
        self.assertEqual(settings["appearance"], "light")
        self.assertFalse(settings["checkForUpdates"])
        self.assertTrue(settings["appendPeriod"])
        self.assertTrue(settings["holdToTalk"])
        self.assertEqual(settings["hotkey"], media.DEFAULT_QUICK_HOTKEY)
        self.assertEqual(settings["longHotkey"], media.DEFAULT_LONG_HOTKEY)
        self.assertEqual(settings["delivery"], "paste_keep_clipboard")

    def test_compose_hero_image_outputs_2400x1370_png(self):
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

    def test_write_demo_transcript_creates_one_paragraph_with_observed_text(self):
        with tempfile.TemporaryDirectory() as tmp:
            txt = Path(tmp) / "eve-demo.txt"
            media.write_demo_transcript(txt, "Spoken sample.", "Observed sample.", "Windows Notepad")
            content = txt.read_text(encoding="utf-8").strip()
            self.assertNotIn("\n", content)
            self.assertIn("Windows Notepad", content)
            self.assertIn("Observed sample.", content)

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


if __name__ == "__main__":
    unittest.main()
