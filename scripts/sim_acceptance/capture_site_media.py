"""Capture website demo video, overlay pill, and light/dark screenshots on a hosted Windows runner."""
from __future__ import annotations

import argparse
import asyncio
import base64
import ctypes
import hashlib
import json
import os
import re
import shutil
import subprocess
import sys
import time
import wave
from ctypes import wintypes
from io import BytesIO
from pathlib import Path

import psutil
from PIL import Image, ImageDraw, ImageFilter

sys.path.insert(0, str(Path(__file__).resolve().parents[2]))
from scripts.sim_acceptance import hosted

NO_WINDOW = hosted.NO_WINDOW
OVERLAY_WIDTH = 320
OVERLAY_HEIGHT = 56
OVERLAY_BOTTOM_MARGIN = 92
VK_F9 = 0x78
WM_GETTEXT = 0x000D
WM_GETTEXTLENGTH = 0x000E
SMTO_ABORTIFHUNG = 0x0002
NOTEPAD_READ_TIMEOUT_MS = 500
SPI_GETWORKAREA = 0x0030
SW_MINIMIZE = 6
SW_RESTORE = 9

DEFAULT_QUICK_HOTKEY = {"keycode": 3675, "ctrlKey": True, "altKey": False, "shiftKey": False, "metaKey": False}
DEFAULT_LONG_HOTKEY = {"keycode": 3675, "ctrlKey": True, "altKey": False, "shiftKey": True, "metaKey": False}

SYNTHETIC_CLIPS = [
    {
        "id": "demo",
        "mode": "quick",
        "text": "Eve turns your voice into text on your own computer.",
    },
    {
        "id": "seed-1",
        "mode": "quick",
        "text": "Draft a short update for the product team about local speech recognition.",
    },
    {
        "id": "seed-2",
        "mode": "quick",
        "text": "Share the meeting notes with everyone before Thursday afternoon.",
    },
    {
        "id": "seed-3",
        "mode": "long",
        "text": "Long recordings stay light because audio spools into temporary chunks.",
    },
    {
        "id": "seed-4",
        "mode": "quick",
        "text": "Pick the small model on CPU, or enable GPU acceleration when available.",
    },
]

PASTE_ABORT_CODE_MAP = {
    "native_clipboard_changed": "20 (ClipboardChanged)",
    "native_foreground_changed": "21 (ForegroundChanged)",
    "paste_expired": "22 (Expired)",
}


class MediaCaptureError(RuntimeError):
    pass


class NotepadAttemptError(MediaCaptureError):
    def __init__(self, message: str, diagnostics: dict) -> None:
        super().__init__(message)
        self.diagnostics = diagnostics


def compute_capture_geometry(
    screen_size: tuple[int, int],
    work_area: tuple[int, int, int, int],
) -> dict[str, tuple[int, int, int, int]]:
    """Compute tight non-overlapping editor bounds, pill bounds, and even ffmpeg capture rect."""
    screen_w, screen_h = screen_size
    work_x, work_y, work_w, work_h = work_area

    pill_x = work_x + round((work_w - OVERLAY_WIDTH) / 2)
    pill_y = work_y + work_h - OVERLAY_HEIGHT - OVERLAY_BOTTOM_MARGIN
    pill_rect = (pill_x, pill_y, OVERLAY_WIDTH, OVERLAY_HEIGHT)

    gap = 20
    top_margin = 14
    bottom_margin = 16
    side_margin = 14

    editor_w = min(780, max(480, work_w - max(220, side_margin * 2)))
    max_editor_h = max(240, pill_y - work_y - gap - top_margin)
    editor_h = min(400, max_editor_h)
    editor_x = work_x + (work_w - editor_w) // 2
    editor_y = pill_y - gap - editor_h
    editor_rect = (editor_x, editor_y, editor_w, editor_h)

    cap_left = max(0, editor_x - side_margin)
    cap_top = max(0, editor_y - top_margin)
    cap_right = min(screen_w, editor_x + editor_w + side_margin)
    cap_bottom = min(screen_h, pill_y + OVERLAY_HEIGHT + bottom_margin)

    cap_w = (cap_right - cap_left) & ~1
    cap_h = (cap_bottom - cap_top) & ~1
    capture_rect = (cap_left, cap_top, cap_w, cap_h)
    return {"editor": editor_rect, "pill": pill_rect, "capture": capture_rect}


def pad_wav_silence(
    source_wav: Path,
    dest_wav: Path,
    *,
    leading_s: float = 0.6,
    trailing_s: float = 0.9,
) -> float:
    """Pad a 16-bit PCM WAV with leading and trailing silence and return total duration in seconds."""
    with wave.open(str(source_wav), "rb") as src:
        params = src.getparams()
        if params.sampwidth != 2:
            raise MediaCaptureError(f"Expected 16-bit PCM WAV, got {params.sampwidth * 8}-bit")
        frames = src.readframes(params.nframes)

    frame_bytes = params.nchannels * params.sampwidth
    lead_frames = max(0, round(leading_s * params.framerate))
    trail_frames = max(0, round(trailing_s * params.framerate))
    lead_bytes = b"\x00" * (lead_frames * frame_bytes)
    trail_bytes = b"\x00" * (trail_frames * frame_bytes)

    dest_wav.parent.mkdir(parents=True, exist_ok=True)
    with wave.open(str(dest_wav), "wb") as dst:
        dst.setparams((params.nchannels, params.sampwidth, params.framerate, 0, "NONE", ""))
        dst.writeframes(lead_bytes + frames + trail_bytes)

    total_frames = lead_frames + params.nframes + trail_frames
    return total_frames / params.framerate


def synthesize_tts_wav(text: str, output_wav: Path, scratch_dir: Path) -> float:
    """Generate a 16kHz 16-bit mono PCM WAV using Windows System.Speech SpeechSynthesizer."""
    raw_wav = scratch_dir / f"{output_wav.stem}.raw.wav"
    ps_script = (
        "Add-Type -AssemblyName System.Speech; "
        "$synth = New-Object System.Speech.Synthesis.SpeechSynthesizer; "
        "$fmt = [System.Speech.AudioFormat.SpeechAudioFormatInfo]::new("
        "16000, [System.Speech.AudioFormat.AudioBitsPerSample]::Sixteen, "
        "[System.Speech.AudioFormat.AudioChannel]::Mono); "
        "$synth.SetOutputToWaveFile($env:EVE_TTS_OUT, $fmt); "
        "$synth.Rate = 0; "
        "$synth.Speak($env:EVE_TTS_TEXT); "
        "$synth.Dispose()"
    )
    encoded = base64.b64encode(ps_script.encode("utf-16-le")).decode("ascii")
    env = {**os.environ, "EVE_TTS_OUT": str(raw_wav), "EVE_TTS_TEXT": text}
    result = subprocess.run(
        ["powershell.exe", "-NoProfile", "-NonInteractive", "-EncodedCommand", encoded],
        check=False,
        env=env,
        capture_output=True,
        text=True,
        timeout=60,
        creationflags=NO_WINDOW,
    )
    if result.returncode != 0 or not raw_wav.exists():
        raise MediaCaptureError(f"Windows TTS synthesis failed (exit {result.returncode})")
    duration_s = pad_wav_silence(raw_wav, output_wav)
    raw_wav.unlink(missing_ok=True)
    return duration_s


def verify_single_insertion(editor_text: str, expected_final: str | None) -> bool:
    """Return True only when the non-empty dictated text appears exactly once in the target editor."""
    if not expected_final:
        return False
    expected = " ".join(expected_final.split())
    observed = " ".join(editor_text.split())
    return bool(expected) and observed == expected


def build_screenshot_settings(existing: dict | None = None, *, appearance: str = "light") -> dict:
    """Return settings for themed screenshots with default hotkeys and clean UI."""
    if appearance not in {"light", "dark"}:
        raise ValueError(f"Unsupported appearance: {appearance}")
    base = dict(existing or {})
    base.update({
        "hotkey": dict(DEFAULT_QUICK_HOTKEY),
        "longHotkey": dict(DEFAULT_LONG_HOTKEY),
        "holdToTalk": True,
        **hosted.DELIVERY_SETTINGS["paste_keep_clipboard"],
        "appendPeriod": True,
        "appendSpace": False,
        "spokenLineBreaks": False,
        "startMinimized": False,
        "launchOnBoot": False,
        "appearance": appearance,
        "checkForUpdates": False,
        "hotwordsEnabled": True,
        "hotwordsCsl": "Kubernetes, CUDA, SQLite, Faster-Whisper",
        "historyRetention": "forever",
        "serverAutoStart": True,
    })
    return base


OVERLAY_STATE_OBSERVER_JS = """(() => {
  const seen = [];
  const record = () => {
    const pill = document.querySelector('.eve-pill');
    const label = document.querySelector('.eve-pill .label')?.textContent?.trim() || '';
    const phase = pill?.dataset.phase || '';
    const open = pill?.dataset.open || '';
    const alert = pill?.dataset.alert || '';
    const last = seen[seen.length - 1];
    if (!last || last.phase !== phase || last.label !== label || last.open !== open) {
      seen.push({ phase, label, open, alert });
    }
  };
  window.evePillStates = seen;
  const obs = new MutationObserver(record);
  obs.observe(document.body, { subtree: true, childList: true, characterData: true, attributes: true });
  record();
  return true;
})()"""

OVERLAY_DONE_TRACKER_JS = """(() => {
  window.__evePillDoneAt = null;
  const check = () => {
    const pill = document.querySelector('.eve-pill');
    const label = document.querySelector('.eve-pill .label')?.textContent?.trim() || '';
    if (pill?.dataset.phase === 'done' && pill?.dataset.open === 'true' && label === 'Paste sent') {
      if (window.__evePillDoneAt === null) window.__evePillDoneAt = performance.now();
    } else {
      window.__evePillDoneAt = null;
    }
  };
  if (!window.__evePillObserverInstalled) {
    window.__evePillObserverInstalled = true;
    new MutationObserver(check).observe(document.body, {
      subtree: true, childList: true, characterData: true, attributes: true,
    });
  }
  check();
  return true;
})()"""

OVERLAY_DONE_READ_JS = """(() => {
  const pill = document.querySelector('.eve-pill');
  const label = document.querySelector('.eve-pill .label')?.textContent?.trim() || '';
  return {
    phase: pill?.dataset.phase || '',
    open: pill?.dataset.open || '',
    label,
    elapsedSinceDoneMs: window.__evePillDoneAt === null ? null : performance.now() - window.__evePillDoneAt,
  };
})()"""


def _dedupe_in_order(items: list[str]) -> list[str]:
    seen: set[str] = set()
    result: list[str] = []
    for item in items:
        if item and item not in seen:
            seen.add(item)
            result.append(item)
    return result


def write_demo_transcript(
    output_txt: Path,
    spoken_text: str,
    observed_text: str,
    target_name: str,
    pill_states: list[dict] | None = None,
) -> None:
    """Write a one-paragraph accessible text alternative matching the observed pill states."""
    if pill_states is None:
        has_starting = True
        live_timers: list[str] = []
        working_label = "Transcribing"
        done_label = "Paste sent"
    else:
        has_starting = any(
            s.get("phase") == "starting" and s.get("label") == "Starting" for s in pill_states
        )
        live_timers = _dedupe_in_order([
            str(s["label"]) for s in pill_states
            if s.get("phase") == "live" and s.get("label")
        ])
        working_labels = [
            str(s["label"]) for s in pill_states
            if s.get("phase") == "working" and s.get("label")
        ]
        working_label = working_labels[-1] if working_labels else "Transcribing"
        done_labels = [
            str(s["label"]) for s in pill_states
            if s.get("phase") == "done" and s.get("label")
        ]
        done_label = done_labels[-1] if done_labels else "Paste sent"

    if len(live_timers) >= 2:
        timer_phrase = f"a live timer ({live_timers[0]} to {live_timers[-1]})"
    elif len(live_timers) == 1:
        timer_phrase = f"a live timer ({live_timers[0]})"
    else:
        timer_phrase = "a live timer"

    opening_clause = (
        f", briefly showing \"Starting\" before switching to {timer_phrase}"
        if has_starting
        else f", where it expands with {timer_phrase}"
    )

    paragraph = (
        f"Screen recording of Eve dictating into {target_name}. "
        f"With {target_name} open and focused, pressing the Quick Dictation hotkey opens Eve's "
        f"translucent pill near the bottom of the screen{opening_clause} and "
        f"voice activity indicator while the phrase \"{spoken_text}\" is spoken. "
        f"Pressing the hotkey again stops recording, the pill displays \"{working_label}\", "
        f"and the recognized text (\"{observed_text}\") is pasted once into {target_name} "
        f"while the pill shows a checkmark with \"{done_label}\" before fading out."
    )
    output_txt.write_text(paragraph + "\n", encoding="utf-8")


def crop_overlay_pill(png_bytes: bytes, output_png: Path, padding: int = 16) -> tuple[int, int]:
    """Verify transparent background and tightly crop the overlay pill PNG around its alpha bounds."""
    with Image.open(BytesIO(png_bytes)) as raw:
        img = raw.convert("RGBA")
    width, height = img.size
    corners = [
        img.getpixel((0, 0)),
        img.getpixel((width - 1, 0)),
        img.getpixel((0, height - 1)),
        img.getpixel((width - 1, height - 1)),
    ]
    if any(px[3] != 0 for px in corners):
        raise MediaCaptureError(f"Overlay screenshot background is not transparent: corners={corners}")
    bbox = img.getchannel("A").getbbox()
    if bbox is None:
        raise MediaCaptureError("Overlay screenshot is completely transparent")
    left, top, right, bottom = bbox
    crop_left = max(0, left - padding)
    crop_top = max(0, top - padding)
    crop_right = min(width, right + padding)
    crop_bottom = min(height, bottom + padding)
    if (crop_right - crop_left) % 2 == 1:
        if crop_right < width:
            crop_right += 1
        elif crop_left > 0:
            crop_left -= 1
    if (crop_bottom - crop_top) % 2 == 1:
        if crop_bottom < height:
            crop_bottom += 1
        elif crop_top > 0:
            crop_top -= 1
    cropped = img.crop((crop_left, crop_top, crop_right, crop_bottom))
    if cropped.width <= cropped.height or cropped.height < 40:
        raise MediaCaptureError(f"Unexpected cropped overlay pill size: {cropped.size}")
    cropped.save(output_png, format="PNG", optimize=True)
    return cropped.size


def _round_card(image_path: Path, target_size: tuple[int, int], border_color: tuple[int, int, int, int]) -> Image.Image:
    card = Image.open(image_path).convert("RGBA").resize(target_size, Image.Resampling.LANCZOS)
    radius = 22
    mask = Image.new("L", target_size, 0)
    draw = ImageDraw.Draw(mask)
    draw.rounded_rectangle((0, 0, target_size[0] - 1, target_size[1] - 1), radius=radius, fill=255)
    rounded = Image.new("RGBA", target_size, (0, 0, 0, 0))
    rounded.paste(card, (0, 0), mask)
    border = ImageDraw.Draw(rounded)
    border.rounded_rectangle(
        (0, 0, target_size[0] - 1, target_size[1] - 1),
        radius=radius,
        outline=border_color,
        width=2,
    )
    return rounded


def _paste_with_shadow(
    canvas: Image.Image,
    card: Image.Image,
    position: tuple[int, int],
    shadow_alpha: int,
    shadow_rgb: tuple[int, int, int] = (18, 18, 16),
) -> None:
    pad = 40
    shadow_layer = Image.new("RGBA", (card.width + pad * 2, card.height + pad * 2), (0, 0, 0, 0))
    shadow_shape = Image.new("RGBA", card.size, (*shadow_rgb, shadow_alpha))
    alpha = card.getchannel("A")
    shadow_layer.paste(shadow_shape, (pad, pad + 14), alpha)
    shadow_layer = shadow_layer.filter(ImageFilter.GaussianBlur(radius=22))
    canvas.alpha_composite(shadow_layer, (position[0] - pad, position[1] - pad))
    canvas.alpha_composite(card, position)


def compose_hero_image(
    insights_png: Path,
    home_png: Path,
    history_png: Path,
    output_png: Path,
    *,
    theme: str = "light",
) -> None:
    """Compose a 2400x1370 hero image from Insights, Home, and History captures for a theme."""
    if theme not in {"light", "dark"}:
        raise ValueError(f"Unsupported hero theme: {theme}")
    width, height = 2400, 1370
    side_size = (720, 1080)
    center_size = (800, 1200)
    if theme == "light":
        canvas_bg = (235, 235, 232, 255)
        side_border = (20, 20, 20, 38)
        center_border = (20, 20, 20, 56)
        shadow_rgb = (18, 18, 16)
        side_shadow_alpha, center_shadow_alpha = 34, 52
    else:
        canvas_bg = (10, 10, 10, 255)
        side_border = (255, 255, 255, 38)
        center_border = (255, 255, 255, 56)
        shadow_rgb = (0, 0, 0)
        side_shadow_alpha, center_shadow_alpha = 90, 130

    canvas = Image.new("RGBA", (width, height), canvas_bg)
    insights_card = _round_card(insights_png, side_size, side_border)
    history_card = _round_card(history_png, side_size, side_border)
    home_card = _round_card(home_png, center_size, center_border)

    _paste_with_shadow(canvas, insights_card, (250, 145), side_shadow_alpha, shadow_rgb)
    _paste_with_shadow(canvas, history_card, (1430, 145), side_shadow_alpha, shadow_rgb)
    _paste_with_shadow(canvas, home_card, (800, 85), center_shadow_alpha, shadow_rgb)

    canvas.convert("RGB").save(output_png, format="PNG", optimize=True)


class Win32DesktopHelper:
    """Win32 helpers for window positioning, focusing, SendInput, and reading Edit controls."""

    def __init__(self) -> None:
        self.user32 = ctypes.WinDLL("user32", use_last_error=True)
        self.kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)

        class KEYBDINPUT(ctypes.Structure):
            _fields_ = [
                ("vk", wintypes.WORD), ("scan", wintypes.WORD), ("flags", wintypes.DWORD),
                ("time", wintypes.DWORD), ("extra", ctypes.c_size_t),
            ]

        class MOUSEINPUT(ctypes.Structure):
            _fields_ = [
                ("x", wintypes.LONG), ("y", wintypes.LONG), ("data", wintypes.DWORD),
                ("flags", wintypes.DWORD), ("time", wintypes.DWORD), ("extra", ctypes.c_size_t),
            ]

        class INPUTDATA(ctypes.Union):
            _fields_ = [("ki", KEYBDINPUT), ("mi", MOUSEINPUT)]

        class INPUT(ctypes.Structure):
            _fields_ = [("type", wintypes.DWORD), ("data", INPUTDATA)]

        self._KEYBDINPUT = KEYBDINPUT
        self._MOUSEINPUT = MOUSEINPUT
        self._INPUTDATA = INPUTDATA
        self._INPUT = INPUT

        self.user32.GetSystemMetrics.argtypes = [ctypes.c_int]
        self.user32.GetSystemMetrics.restype = ctypes.c_int
        self.user32.SystemParametersInfoW.argtypes = [wintypes.UINT, wintypes.UINT, ctypes.c_void_p, wintypes.UINT]
        self.user32.SystemParametersInfoW.restype = wintypes.BOOL
        self.user32.GetForegroundWindow.restype = wintypes.HWND
        self.user32.SetForegroundWindow.argtypes = [wintypes.HWND]
        self.user32.SetForegroundWindow.restype = wintypes.BOOL
        self.user32.MoveWindow.argtypes = [wintypes.HWND, ctypes.c_int, ctypes.c_int, ctypes.c_int, ctypes.c_int, wintypes.BOOL]
        self.user32.MoveWindow.restype = wintypes.BOOL
        self.user32.ShowWindow.argtypes = [wintypes.HWND, ctypes.c_int]
        self.user32.ShowWindow.restype = wintypes.BOOL
        self.user32.IsWindowVisible.argtypes = [wintypes.HWND]
        self.user32.IsWindowVisible.restype = wintypes.BOOL
        self.user32.SetWindowPos.argtypes = [wintypes.HWND, wintypes.HWND, ctypes.c_int, ctypes.c_int, ctypes.c_int, ctypes.c_int, wintypes.UINT]
        self.user32.SetWindowPos.restype = wintypes.BOOL
        self.user32.GetWindowThreadProcessId.argtypes = [wintypes.HWND, ctypes.POINTER(wintypes.DWORD)]
        self.user32.GetWindowThreadProcessId.restype = wintypes.DWORD
        self.user32.FindWindowExW.argtypes = [wintypes.HWND, wintypes.HWND, wintypes.LPCWSTR, wintypes.LPCWSTR]
        self.user32.FindWindowExW.restype = wintypes.HWND
        self.user32.GetClassNameW.argtypes = [wintypes.HWND, wintypes.LPWSTR, ctypes.c_int]
        self.user32.GetClassNameW.restype = ctypes.c_int
        self.user32.SendMessageTimeoutW.argtypes = [
            wintypes.HWND,
            wintypes.UINT,
            wintypes.WPARAM,
            wintypes.LPARAM,
            wintypes.UINT,
            wintypes.UINT,
            ctypes.POINTER(ctypes.c_size_t),
        ]
        self.user32.SendMessageTimeoutW.restype = ctypes.c_ssize_t
        self.user32.SetCursorPos.argtypes = [ctypes.c_int, ctypes.c_int]
        self.user32.SetCursorPos.restype = wintypes.BOOL
        self.user32.SendInput.argtypes = [wintypes.UINT, ctypes.POINTER(INPUT), ctypes.c_int]
        self.user32.SendInput.restype = wintypes.UINT
        self.kernel32.GetTickCount64.restype = ctypes.c_uint64

    def screen_and_work_area(self) -> tuple[tuple[int, int], tuple[int, int, int, int]]:
        screen_w = self.user32.GetSystemMetrics(0)
        screen_h = self.user32.GetSystemMetrics(1)
        rect = wintypes.RECT()
        if not self.user32.SystemParametersInfoW(SPI_GETWORKAREA, 0, ctypes.byref(rect), 0):
            return (screen_w, screen_h), (0, 0, screen_w, screen_h)
        return (screen_w, screen_h), (rect.left, rect.top, rect.right - rect.left, rect.bottom - rect.top)

    def find_window_by_pid(self, pid: int) -> int | None:
        found: list[int] = []
        enum_proc = ctypes.WINFUNCTYPE(wintypes.BOOL, wintypes.HWND, wintypes.LPARAM)

        def callback(hwnd: int, _lparam: int) -> bool:
            if not self.user32.IsWindowVisible(hwnd):
                return True
            proc_id = wintypes.DWORD()
            self.user32.GetWindowThreadProcessId(hwnd, ctypes.byref(proc_id))
            if proc_id.value == pid:
                found.append(hwnd)
                return False
            return True

        self.user32.EnumWindows(enum_proc(callback), 0)
        return found[0] if found else None

    def minimize_unrelated_windows(self, keep_pids: set[int]) -> None:
        enum_proc = ctypes.WINFUNCTYPE(wintypes.BOOL, wintypes.HWND, wintypes.LPARAM)
        buf = ctypes.create_unicode_buffer(64)

        def callback(hwnd: int, _lparam: int) -> bool:
            if not self.user32.IsWindowVisible(hwnd):
                return True
            proc_id = wintypes.DWORD()
            self.user32.GetWindowThreadProcessId(hwnd, ctypes.byref(proc_id))
            if proc_id.value in keep_pids:
                return True
            self.user32.GetClassNameW(hwnd, buf, 64)
            if buf.value in {"Shell_TrayWnd", "Progman", "WorkerW", "Shell_SecondaryTrayWnd"}:
                return True
            self.user32.ShowWindow(hwnd, SW_MINIMIZE)
            return True

        self.user32.EnumWindows(enum_proc(callback), 0)

    def focus_and_place(self, hwnd: int, rect: tuple[int, int, int, int]) -> None:
        x, y, w, h = rect
        hwnd_topmost = -1
        hwnd_notopmost = -2
        swp_showwindow = 0x0040
        self.user32.ShowWindow(hwnd, SW_RESTORE)
        self.user32.MoveWindow(hwnd, x, y, w, h, True)
        self.user32.SetWindowPos(hwnd, hwnd_topmost, x, y, w, h, swp_showwindow)
        self.user32.SetForegroundWindow(hwnd)
        click_x, click_y = x + w // 2, y + h // 2
        click = (self._INPUT * 2)(
            self._INPUT(0, self._INPUTDATA(mi=self._MOUSEINPUT(0, 0, 0, 2, 0, 0))),
            self._INPUT(0, self._INPUTDATA(mi=self._MOUSEINPUT(0, 0, 0, 4, 0, 0))),
        )
        if self.user32.SetCursorPos(click_x, click_y):
            self.user32.SendInput(2, click, ctypes.sizeof(self._INPUT))
        self.user32.SetForegroundWindow(hwnd)
        self.user32.SetWindowPos(hwnd, hwnd_notopmost, x, y, w, h, swp_showwindow)
        if self.user32.GetForegroundWindow() != hwnd:
            raise MediaCaptureError("Target editor window could not gain foreground focus")
        tick = self.kernel32.GetTickCount64()
        while self.kernel32.GetTickCount64() <= tick:
            time.sleep(0.002)

    def send_vk(self, vk: int) -> None:
        seq = (self._INPUT * 2)(
            self._INPUT(1, self._INPUTDATA(ki=self._KEYBDINPUT(vk, 0, 0, 0, 0))),
            self._INPUT(1, self._INPUTDATA(ki=self._KEYBDINPUT(vk, 0, 2, 0, 0))),
        )
        if self.user32.SendInput(2, seq, ctypes.sizeof(self._INPUT)) != 2:
            raise MediaCaptureError("SendInput failed")

    def read_notepad_text(self, notepad_hwnd: int, timeout_ms: int = NOTEPAD_READ_TIMEOUT_MS) -> str | None:
        edit_hwnd = self.user32.FindWindowExW(notepad_hwnd, 0, "Edit", None)
        if not edit_hwnd:
            return None
        length_res = ctypes.c_size_t()
        if not self.user32.SendMessageTimeoutW(
            edit_hwnd,
            WM_GETTEXTLENGTH,
            0,
            0,
            SMTO_ABORTIFHUNG,
            timeout_ms,
            ctypes.byref(length_res),
        ):
            raise MediaCaptureError("Notepad Edit control timed out reading text length")
        length = int(length_res.value)
        buf = ctypes.create_unicode_buffer(length + 2)
        copied_res = ctypes.c_size_t()
        if not self.user32.SendMessageTimeoutW(
            edit_hwnd,
            WM_GETTEXT,
            length + 1,
            ctypes.addressof(buf),
            SMTO_ABORTIFHUNG,
            timeout_ms,
            ctypes.byref(copied_res),
        ):
            raise MediaCaptureError("Notepad Edit control timed out reading text")
        return buf.value

    def get_window_class(self, hwnd: int) -> str:
        if not hwnd:
            return ""
        buf = ctypes.create_unicode_buffer(128)
        self.user32.GetClassNameW(hwnd, buf, 128)
        return buf.value

    def list_child_classes(self, hwnd: int) -> list[str]:
        classes: list[str] = []
        child = 0
        while True:
            child = self.user32.FindWindowExW(hwnd, child, None, None)
            if not child:
                break
            cls_name = self.get_window_class(child)
            if cls_name:
                classes.append(cls_name)
        return classes

    def get_window_pid(self, hwnd: int) -> int:
        if not hwnd:
            return 0
        proc_id = wintypes.DWORD()
        self.user32.GetWindowThreadProcessId(hwnd, ctypes.byref(proc_id))
        return int(proc_id.value)

    def foreground_info(self, expected_hwnd: int | None = None) -> dict:
        hwnd = int(self.user32.GetForegroundWindow() or 0)
        pid = self.get_window_pid(hwnd)
        proc_name = ""
        if pid:
            try:
                proc_name = psutil.Process(pid).name()
            except psutil.Error:
                proc_name = "unavailable"
        info = {
            "hwnd": hwnd,
            "window_class": self.get_window_class(hwnd),
            "pid": pid,
            "process_name": proc_name,
        }
        if expected_hwnd is not None:
            info["matches_target_hwnd"] = hwnd == expected_hwnd
        return info


def describe_notepad_process(pid: int) -> dict:
    """Classify the spawned Notepad process without exposing full local filesystem paths."""
    try:
        proc = psutil.Process(pid)
        exe = proc.exe()
        lower = exe.lower()
        if "windowsapps" in lower:
            variant = "modern-store-app"
        elif "\\windows\\system32\\" in lower or "\\windows\\syswow64\\" in lower:
            variant = "classic-system32"
        else:
            variant = "other"
        return {
            "pid": pid,
            "process_name": proc.name(),
            "exe_basename": Path(exe).name,
            "process_variant": variant,
            "children": [child.name() for child in proc.children(recursive=True)],
        }
    except psutil.Error as exc:
        return {"pid": pid, "error": type(exc).__name__}


def _sanitize_log_line(line: str) -> str:
    redacted = re.sub(r"[A-Za-z]:\\[^\s\"']+", "<win-path>", line.rstrip("\r\n"))
    return redacted[:300]


def collect_notepad_paste_diagnostics(
    stdout: Path,
    stderr: Path,
    state: dict,
    extra: dict,
) -> dict:
    """Extract B4_PERF trace, pastePreDispatchReason, abort code, and helper log clues."""
    traces = hosted.read_perf(stdout) if stdout.exists() else []
    latest = traces[-1] if traces else {}
    reason = latest.get("pastePreDispatchReason")
    relevant_lines: list[str] = []
    keywords = ("paste", "clipboard", "foreground", "snapshot", "aborted", "delivery")
    for path in (stdout, stderr):
        if not path.exists():
            continue
        for line in path.read_text(encoding="utf-8", errors="replace").splitlines():
            if "B4_PERF" in line:
                continue
            lower = line.lower()
            if any(word in lower for word in keywords):
                relevant_lines.append(f"{path.name}: {_sanitize_log_line(line)}")

    return {
        **extra,
        "finals_count": len(state.get("finals") or []),
        "delivery": state.get("delivery"),
        "perf_trace_count": len(traces),
        "b4_perf": {
            "status": latest.get("status"),
            "pastePreDispatchReason": reason,
            "hotkeyToStopAcceptedMs": latest.get("hotkeyToStopAcceptedMs"),
            "main": latest.get("main"),
        } if latest else None,
        "paste_abort_code": PASTE_ABORT_CODE_MAP.get(reason) if isinstance(reason, str) else None,
        "paste_diagnostics": hosted.detect_paste_diagnostics(stdout, stderr),
        "helper_log_lines": relevant_lines[-20:],
    }


def configure_notepad_preferences() -> None:
    """Set a legible 16pt font and clean layout for classic Windows Notepad."""
    script = (
        "$path = 'HKCU:\\Software\\Microsoft\\Notepad'; "
        "if (-not (Test-Path $path)) { New-Item -Path $path -Force | Out-Null }; "
        "Set-ItemProperty -Path $path -Name 'iPointSize' -Value 160 -Type DWord; "
        "Set-ItemProperty -Path $path -Name 'lfFaceName' -Value 'Segoe UI' -Type String; "
        "Set-ItemProperty -Path $path -Name 'fWrap' -Value 1 -Type DWord"
    )
    encoded = base64.b64encode(script.encode("utf-16-le")).decode("ascii")
    subprocess.run(
        ["powershell.exe", "-NoProfile", "-NonInteractive", "-EncodedCommand", encoded],
        check=False,
        capture_output=True,
        creationflags=NO_WINDOW,
    )


async def dismiss_launch_intro(main: hosted.Cdp) -> None:
    await main.eval("localStorage.setItem('eve.launchIntroSeen', '1')")
    await hosted.poll(
        lambda: main.eval("document.querySelector('.app-shell--booting') === null"),
        bool,
        15,
        failure="main-renderer-unavailable",
    )


async def wait_for_first_audio(stdout: Path, main: hosted.Cdp) -> None:
    async def first_audio() -> dict | None:
        return next(
            (trace for trace in reversed(hosted.read_perf(stdout)) if trace["main"]["firstAudioSentAt"] is not None),
            None,
        )

    await hosted.poll(first_audio, bool, 10)
    await hosted.poll(
        lambda: hosted.recording(main),
        lambda value: value["state"] in hosted.LISTENING,
        5,
    )


def build_postprocess_command(
    raw_video: Path,
    audio_wav: Path,
    hotkey_delay_ms: int,
    final_mp4: Path,
) -> list[str]:
    """Build the single-filter_complex ffmpeg command for H.264 MP4 with synced TTS audio."""
    delay_ms = max(0, hotkey_delay_ms)
    filter_complex = (
        "[0:v]scale='min(960,iw)':-2:flags=lanczos,pad=ceil(iw/2)*2:ceil(ih/2)*2[vid];"
        f"[1:a]adelay={delay_ms}:all=1,apad[aud]"
    )
    return [
        "ffmpeg", "-y",
        "-i", str(raw_video),
        "-i", str(audio_wav),
        "-filter_complex", filter_complex,
        "-map", "[vid]",
        "-map", "[aud]",
        "-c:v", "libx264",
        "-preset", "slow",
        "-crf", "20",
        "-pix_fmt", "yuv420p",
        "-c:a", "aac",
        "-b:a", "128k",
        "-shortest",
        "-movflags", "+faststart",
        str(final_mp4),
    ]


def _run_ffmpeg_checked(cmd: list[str], label: str, timeout_s: float = 180) -> subprocess.CompletedProcess[str]:
    try:
        result = subprocess.run(
            cmd,
            check=False,
            capture_output=True,
            text=True,
            timeout=timeout_s,
            creationflags=NO_WINDOW,
        )
    except subprocess.TimeoutExpired as exc:
        raise MediaCaptureError(f"{label} timed out after {timeout_s}s") from exc
    if result.returncode != 0:
        err_tail = (result.stderr or "")[-1500:]
        raise MediaCaptureError(f"{label} exited {result.returncode}: {err_tail}")
    return result


def postprocess_demo_video(
    raw_video: Path,
    audio_wav: Path,
    hotkey_delay_ms: int,
    final_mp4: Path,
    poster_png: Path,
) -> dict:
    """Encode H.264 MP4 with synced TTS audio, extract poster PNG, and return ffprobe metadata."""
    _run_ffmpeg_checked(
        build_postprocess_command(raw_video, audio_wav, hotkey_delay_ms, final_mp4),
        "ffmpeg postprocess",
    )
    _run_ffmpeg_checked(
        [
            "ffmpeg", "-y", "-sseof", "-1.2", "-i", str(final_mp4),
            "-frames:v", "1", "-update", "1", str(poster_png),
        ],
        "ffmpeg poster",
    )
    probe = _run_ffmpeg_checked(
        [
            "ffprobe", "-v", "error", "-show_entries", "format=duration,size",
            "-show_entries", "stream=width,height,codec_name", "-of", "json", str(final_mp4),
        ],
        "ffprobe",
    )
    return json.loads(probe.stdout)


_FFMPEG_FIRST_FRAME_RE = re.compile(rb"frame=\s*[1-9]\d*")


async def _wait_for_ffmpeg_first_frame(
    ffmpeg_proc: subprocess.Popen,
    log_path: Path,
    timeout_s: float = 10.0,
) -> float:
    """Wait until ffmpeg gdigrab reports its first encoded frame and return the perf_counter timestamp."""
    deadline = time.perf_counter() + timeout_s
    while time.perf_counter() < deadline:
        if log_path.exists() and _FFMPEG_FIRST_FRAME_RE.search(log_path.read_bytes()):
            return time.perf_counter()
        if ffmpeg_proc.poll() is not None:
            raise MediaCaptureError(f"ffmpeg gdigrab exited {ffmpeg_proc.returncode} before capturing a frame")
        await asyncio.sleep(0.02)
    raise MediaCaptureError(f"ffmpeg gdigrab did not capture first frame within {timeout_s}s")


async def _capture_gdigrab_recording(
    raw_video: Path,
    capture_rect: tuple[int, int, int, int],
    drive_dictation,
    *,
    capture_ready_timeout_s: float = 10.0,
) -> int:
    """Record a desktop region with ffmpeg gdigrab and measure hotkey delay from the first captured frame."""
    cap_x, cap_y, cap_w, cap_h = capture_rect
    log_path = raw_video.with_suffix(".ffmpeg.log")
    ffmpeg_cmd = [
        "ffmpeg", "-y", "-stats", "-stats_period", "0.05",
        "-f", "gdigrab", "-framerate", "30",
        "-offset_x", str(cap_x), "-offset_y", str(cap_y),
        "-video_size", f"{cap_w}x{cap_h}", "-i", "desktop",
        "-c:v", "libx264", "-preset", "ultrafast", "-crf", "16", "-pix_fmt", "yuv420p",
        str(raw_video),
    ]
    with log_path.open("wb") as log_file:
        ffmpeg_proc = await asyncio.to_thread(
            subprocess.Popen,
            ffmpeg_cmd,
            stdin=subprocess.PIPE,
            stdout=subprocess.DEVNULL,
            stderr=log_file,
            creationflags=NO_WINDOW,
        )
        try:
            first_frame_at = await _wait_for_ffmpeg_first_frame(
                ffmpeg_proc,
                log_path,
                timeout_s=capture_ready_timeout_s,
            )
            hotkey_started = await drive_dictation()
        finally:
            if ffmpeg_proc.poll() is None and ffmpeg_proc.stdin is not None:
                try:
                    ffmpeg_proc.stdin.write(b"q")
                    ffmpeg_proc.stdin.flush()
                    ffmpeg_proc.stdin.close()
                except OSError:
                    pass
            try:
                ffmpeg_proc.wait(timeout=15)
            except subprocess.TimeoutExpired:
                ffmpeg_proc.kill()
                ffmpeg_proc.wait(timeout=5)

    if ffmpeg_proc.returncode != 0 or not raw_video.exists() or raw_video.stat().st_size == 0:
        err_text = log_path.read_text(encoding="utf-8", errors="replace")[-1500:] if log_path.exists() else ""
        raise MediaCaptureError(f"ffmpeg gdigrab exited {ffmpeg_proc.returncode}: {err_text}")
    return round((hotkey_started - first_frame_at) * 1000)


async def record_demo_with_notepad(
    root: Path,
    install: Path,
    demo_clip: dict,
    out_dir: Path,
    win32: Win32DesktopHelper,
) -> dict:
    configure_notepad_preferences()
    raw_mkv = root / "demo-raw.mkv"
    final_mp4 = out_dir / "eve-demo.mp4"
    poster_png = out_dir / "eve-demo-poster.png"
    transcript_txt = out_dir / "eve-demo.txt"

    screen_size, work_area = win32.screen_and_work_area()
    geom = compute_capture_geometry(screen_size, work_area)
    editor_rect = geom["editor"]
    cap_x, cap_y, cap_w, cap_h = geom["capture"]

    async with hosted.app_session(root, install, demo_clip, trace=True, label="demo") as (main, process, _owner, stdout, stderr):
        await dismiss_launch_intro(main)
        await main.eval("window.murmurMain.closeWindow()")
        await asyncio.sleep(0.4)

        notepad = await asyncio.to_thread(subprocess.Popen, ["notepad.exe"], creationflags=0)
        try:
            hwnd = await hosted.poll(
                lambda: asyncio.to_thread(win32.find_window_by_pid, notepad.pid),
                bool,
                10,
            )
            await hosted.poll(
                lambda: asyncio.to_thread(lambda: win32.read_notepad_text(hwnd) is not None),
                bool,
                5,
                failure="notepad-edit-control-unavailable",
            )
            notepad_meta = {
                "notepad_process": describe_notepad_process(notepad.pid),
                "hwnd": int(hwnd),
                "window_class": win32.get_window_class(hwnd),
                "child_classes": win32.list_child_classes(hwnd),
            }

            win32.minimize_unrelated_windows({notepad.pid, process.pid, os.getpid()})
            await asyncio.sleep(0.3)
            win32.focus_and_place(hwnd, editor_rect)
            await asyncio.sleep(0.3)

            foreground_trace: dict[str, dict] = {}

            async def drive() -> float:
                await asyncio.sleep(1.0)
                foreground_trace["before_start_hotkey"] = win32.foreground_info(hwnd)
                hotkey_started = time.perf_counter()
                win32.send_vk(VK_F9)
                await wait_for_first_audio(stdout, main)
                await asyncio.sleep(demo_clip["duration_s"] + 0.3)
                foreground_trace["before_stop_hotkey"] = win32.foreground_info(hwnd)
                win32.send_vk(VK_F9)
                await hosted.poll(
                    lambda: hosted.recording(main),
                    lambda value: value["state"] == "idle",
                    45,
                )
                await asyncio.sleep(2.0)
                foreground_trace["after_idle"] = win32.foreground_info(hwnd)
                return hotkey_started

            async with hosted.overlay_observer(main, install) as overlay:
                await overlay.eval(OVERLAY_STATE_OBSERVER_JS)
                hotkey_delay_ms = await _capture_gdigrab_recording(raw_mkv, geom["capture"], drive)
                pill_states = await overlay.eval("window.evePillStates || []")

            state = await main.eval("window.eveQaState")
            finals = state["finals"]
            final_text = finals[0] if len(finals) == 1 else None
            editor_text = (await asyncio.to_thread(win32.read_notepad_text, hwnd)) or ""
            diagnostics = collect_notepad_paste_diagnostics(
                stdout,
                stderr,
                state,
                {
                    **notepad_meta,
                    "editor_len": len(editor_text),
                    "foreground": foreground_trace,
                },
            )
            print(f"[NOTEPAD DIAGNOSTICS] {json.dumps(diagnostics)}", flush=True)
            if not verify_single_insertion(editor_text, final_text):
                raise NotepadAttemptError(
                    f"notepad-insertion-mismatch (finals={len(finals)}, "
                    f"delivery={state.get('delivery')}, editor_len={len(editor_text)}, "
                    f"reason={diagnostics.get('b4_perf', {}).get('pastePreDispatchReason') if diagnostics.get('b4_perf') else None})",
                    diagnostics,
                )
            if not any(s.get("phase") == "done" and s.get("label") == "Paste sent" for s in pill_states):
                raise MediaCaptureError(f"overlay-paste-sent-not-observed: {pill_states}")
        finally:
            if notepad.poll() is None:
                notepad.kill()
                notepad.wait(timeout=5)

    probe = postprocess_demo_video(raw_mkv, Path(demo_clip["audio"]), hotkey_delay_ms, final_mp4, poster_png)
    write_demo_transcript(transcript_txt, demo_clip["text"], final_text.strip(), "Windows Notepad", pill_states=pill_states)
    return {
        "target": "notepad",
        "observed_text": final_text.strip(),
        "capture_rect": [cap_x, cap_y, cap_w, cap_h],
        "pill_states": pill_states,
        "notepad_diagnostics": diagnostics,
        "probe": probe,
    }


async def record_demo_with_fallback_editor(
    root: Path,
    install: Path,
    demo_clip: dict,
    out_dir: Path,
    win32: Win32DesktopHelper,
) -> dict:
    """Fallback to the sim_acceptance Tkinter editor if Notepad is unavailable on the runner."""
    raw_mkv = root / "demo-fallback-raw.mkv"
    final_mp4 = out_dir / "eve-demo.mp4"
    poster_png = out_dir / "eve-demo-poster.png"
    transcript_txt = out_dir / "eve-demo.txt"

    screen_size, work_area = win32.screen_and_work_area()
    geom = compute_capture_geometry(screen_size, work_area)
    editor_rect = geom["editor"]
    cap_x, cap_y, cap_w, cap_h = geom["capture"]

    editor_proc = await asyncio.create_subprocess_exec(
        sys.executable, str(hosted.HERE / "desktop.py"),
        stdin=asyncio.subprocess.PIPE,
        stdout=asyncio.subprocess.PIPE,
        stderr=asyncio.subprocess.DEVNULL,
        creationflags=NO_WINDOW,
    )
    desktop = hosted.Desktop(editor_proc)
    try:
        async with hosted.app_session(root, install, demo_clip, trace=True, label="demo-fallback") as (main, process, _owner, stdout, _stderr):
            await dismiss_launch_intro(main)
            await main.eval("window.murmurMain.closeWindow()")
            await asyncio.sleep(0.4)
            await desktop.send("reset")
            hwnd = win32.find_window_by_pid(editor_proc.pid)
            if hwnd:
                win32.minimize_unrelated_windows({editor_proc.pid, process.pid, os.getpid()})
                win32.focus_and_place(hwnd, editor_rect)

            async def drive() -> float:
                await asyncio.sleep(1.0)
                hotkey_started = time.perf_counter()
                await desktop.send("key", mode="quick")
                await wait_for_first_audio(stdout, main)
                await asyncio.sleep(demo_clip["duration_s"] + 0.3)
                await desktop.send("key", mode="quick")
                await hosted.poll(
                    lambda: hosted.recording(main),
                    lambda value: value["state"] == "idle",
                    45,
                )
                await asyncio.sleep(2.0)
                return hotkey_started

            async with hosted.overlay_observer(main, install) as overlay:
                await overlay.eval(OVERLAY_STATE_OBSERVER_JS)
                hotkey_delay_ms = await _capture_gdigrab_recording(raw_mkv, geom["capture"], drive)
                pill_states = await overlay.eval("window.evePillStates || []")

            state = await main.eval("window.eveQaState")
            finals = state["finals"]
            final_text = finals[0] if len(finals) == 1 else None
            editor = await desktop.send("read", final=final_text)
            if not verify_single_insertion(editor["text"], final_text):
                raise MediaCaptureError("fallback-editor-insertion-mismatch")
            if not any(s.get("phase") == "done" and s.get("label") == "Paste sent" for s in pill_states):
                raise MediaCaptureError(f"overlay-paste-sent-not-observed: {pill_states}")
    finally:
        if editor_proc.returncode is None:
            editor_proc.kill()
        await editor_proc.wait()

    probe = postprocess_demo_video(raw_mkv, Path(demo_clip["audio"]), hotkey_delay_ms, final_mp4, poster_png)
    write_demo_transcript(transcript_txt, demo_clip["text"], final_text.strip(), "the test editor", pill_states=pill_states)
    return {
        "target": "desktop-editor",
        "observed_text": final_text.strip(),
        "capture_rect": [cap_x, cap_y, cap_w, cap_h],
        "pill_states": pill_states,
        "probe": probe,
    }


async def capture_overlay_pill(root: Path, install: Path, clip: dict, out_dir: Path) -> dict:
    """Capture the standalone overlay pill in its 'Paste sent' done state with transparent background."""
    target_path = out_dir / "eve-overlay.png"
    editor_proc = await asyncio.create_subprocess_exec(
        sys.executable, str(hosted.HERE / "desktop.py"),
        stdin=asyncio.subprocess.PIPE,
        stdout=asyncio.subprocess.PIPE,
        stderr=asyncio.subprocess.DEVNULL,
        creationflags=NO_WINDOW,
    )
    desktop = hosted.Desktop(editor_proc)
    try:
        async with hosted.app_session(root, install, clip, trace=False, label="overlay-pill") as (main, _process, _owner, _stdout, _stderr):
            await dismiss_launch_intro(main)
            await main.eval("window.murmurMain.closeWindow()")
            await asyncio.sleep(0.4)

            async with hosted.overlay_observer(main, install) as overlay:
                await overlay.send("Emulation.setDeviceMetricsOverride", {
                    "width": OVERLAY_WIDTH,
                    "height": OVERLAY_HEIGHT,
                    "deviceScaleFactor": 4,
                    "mobile": False,
                })
                try:
                    await overlay.eval(OVERLAY_DONE_TRACKER_JS)
                    for _attempt in range(2):
                        await desktop.send("reset")
                        await desktop.send("key", mode="quick")
                        await hosted.poll(
                            lambda: hosted.recording(main),
                            lambda value: value["state"] in hosted.LISTENING,
                            10,
                        )
                        await asyncio.sleep(clip["duration_s"] + 0.3)
                        await desktop.send("key", mode="quick")

                        deadline = time.perf_counter() + 45
                        pill_state = None
                        while time.perf_counter() < deadline:
                            candidate = await overlay.eval(OVERLAY_DONE_READ_JS)
                            if (
                                candidate.get("phase") == "done"
                                and candidate.get("open") == "true"
                                and candidate.get("label") == "Paste sent"
                            ):
                                pill_state = candidate
                                break
                            await asyncio.sleep(0.025)
                        if pill_state is None:
                            raise MediaCaptureError("Overlay pill did not enter 'Paste sent' done state")

                        elapsed_ms = pill_state.get("elapsedSinceDoneMs") or 0
                        if elapsed_ms < 280:
                            await asyncio.sleep((280 - elapsed_ms) / 1000.0)

                        shot = await overlay.send(
                            "Page.captureScreenshot",
                            {"format": "png", "fromSurface": True, "omitBackground": True},
                        )
                        post_state = await overlay.eval(OVERLAY_DONE_READ_JS)
                        if (
                            post_state.get("phase") == "done"
                            and post_state.get("open") == "true"
                            and post_state.get("label") == "Paste sent"
                        ):
                            size = crop_overlay_pill(base64.b64decode(shot["data"]), target_path)
                            return {
                                "file": "eve-overlay.png",
                                "size": list(size),
                                "bytes": target_path.stat().st_size,
                                "label": "Paste sent",
                            }

                        await hosted.poll(
                            lambda: hosted.recording(main),
                            lambda value: value["state"] == "idle",
                            10,
                        )
                        await asyncio.sleep(1.2)
                    raise MediaCaptureError("Overlay pill dwell elapsed before screenshot completed")
                finally:
                    await overlay.send("Emulation.clearDeviceMetricsOverride", {})
    finally:
        if editor_proc.returncode is None:
            editor_proc.kill()
        await editor_proc.wait()


async def seed_history(root: Path, install: Path, clips: list[dict]) -> list[str]:
    """Run real dictations for all synthetic clips into a clean profile for History and Insights."""
    editor_proc = await asyncio.create_subprocess_exec(
        sys.executable, str(hosted.HERE / "desktop.py"),
        stdin=asyncio.subprocess.PIPE,
        stdout=asyncio.subprocess.PIPE,
        stderr=asyncio.subprocess.DEVNULL,
        creationflags=NO_WINDOW,
    )
    desktop = hosted.Desktop(editor_proc)
    observed_finals: list[str] = []
    try:
        for clip in clips:
            async with hosted.app_session(root, install, clip, trace=True, label=clip["id"]) as (main, process, _owner, stdout, _stderr):
                record, _ = await hosted.capture(main, process, desktop, stdout, clip)
                if record["failed"] or not record["history_correct"]:
                    raise MediaCaptureError(f"Failed seeding clip {clip['id']}")
                state = await main.eval("window.eveQaState")
                observed_finals.append(state["finals"][0])
    finally:
        if editor_proc.returncode is None:
            editor_proc.kill()
        await editor_proc.wait()
    return observed_finals


def verify_home_streak_text(streak_info: dict | None) -> None:
    """Assert Home Streak displays '1 day' and never '1 days'."""
    if not streak_info:
        raise MediaCaptureError("Home Streak row missing or still loading")
    num = str(streak_info.get("num") or "").strip()
    unit = str(streak_info.get("unit") or "").strip()
    body_text = str(streak_info.get("bodyText") or "")
    if num != "1" or unit != "day":
        raise MediaCaptureError(f"Expected Home Streak to show '1 day', observed '{num} {unit}'")
    if "1 days" in body_text.lower():
        raise MediaCaptureError("Home UI unexpectedly contains '1 days'")


async def set_app_appearance(main: hosted.Cdp, theme: str) -> None:
    """Switch Eve's appearance via the Settings UI when mounted, or IPC before Settings mounts."""
    if theme not in {"light", "dark"}:
        raise ValueError(f"Unsupported appearance: {theme}")
    clicked_ui = await main.eval(
        "(() => {"
        " const buttons = [...document.querySelectorAll('[aria-label=\"Appearance\"] button')];"
        f" const target = buttons.find(btn => btn.textContent?.trim() === {json.dumps(theme)});"
        " if (!target) return false;"
        " target.click();"
        " return true;"
        "})()"
    )
    if not clicked_ui:
        await main.eval(f"window.murmurMain.updateSetting('appearance', {json.dumps(theme)})")


async def capture_screenshots(root: Path, install: Path, clip: dict, out_dir: Path) -> dict:
    """Capture Home, Insights, History, Settings, and Hero in light and dark themes at 600x900@2x via CDP."""
    profile = root / "profile" / "Eve"
    settings_path = profile / "settings.json"
    existing = json.loads(settings_path.read_text(encoding="utf-8")) if settings_path.exists() else {}
    settings_path.write_text(json.dumps(build_screenshot_settings(existing, appearance="light"), indent=2), encoding="utf-8")

    captured: dict[str, dict] = {}
    async with hosted.app_session(root, install, clip, trace=False, label="screenshots") as (main, _process, _owner, _stdout, _stderr):
        await dismiss_launch_intro(main)
        await main.send("Emulation.setDeviceMetricsOverride", {
            "width": 600,
            "height": 900,
            "deviceScaleFactor": 2,
            "mobile": False,
        })
        try:
            for theme in ("light", "dark"):
                expected_bg = "rgb(244, 244, 242)" if theme == "light" else "rgb(11, 11, 11)"
                expect_light_class = "true" if theme == "light" else "false"
                await set_app_appearance(main, theme)
                await hosted.poll(
                    lambda expect=expect_light_class, bg=expected_bg: main.eval(
                        "(() => {"
                        " const shell = document.querySelector('.eve-shell');"
                        " if (!shell) return false;"
                        f" const hasLight = shell.classList.contains('eve-shell--light') === {expect};"
                        f" return hasLight && getComputedStyle(shell).backgroundColor === {json.dumps(bg)};"
                        "})()"
                    ),
                    bool,
                    10,
                    failure="renderer-command-error",
                )
                await asyncio.sleep(0.8)

                suffix = "" if theme == "light" else "-dark"
                for view in ("home", "insights", "history", "settings"):
                    filename = f"eve-{view}{suffix}.png"
                    clicked = await main.eval(
                        f"(() => {{ const btn = document.querySelector('[data-view=\"{view}\"]'); "
                        "if (!btn) return false; btn.click(); return true; })()"
                    )
                    if not clicked:
                        raise MediaCaptureError(f"Navigation tab not found for {view}")
                    if view in {"history", "settings"}:
                        await main.eval(
                            f"document.querySelector('[data-scroll-owner=\"{view}\"]')?.scrollTo(0, 0)"
                        )
                    await asyncio.sleep(1.5)

                    if view == "home":
                        streak_info = await hosted.poll(
                            lambda: main.eval(
                                "(() => {"
                                " const rows = [...document.querySelectorAll('.home-stat-row')];"
                                " const row = rows.find(r => r.firstElementChild?.textContent?.trim() === 'Streak');"
                                " if (!row) return null;"
                                " const num = row.querySelector('b > span')?.textContent?.trim() || '';"
                                " const unit = row.querySelector('b > small')?.textContent?.trim() || '';"
                                " if (!num || num === '—' || !unit) return null;"
                                " return { num, unit, bodyText: document.body.innerText };"
                                "})()"
                            ),
                            bool,
                            15,
                            failure="renderer-command-error",
                        )
                        verify_home_streak_text(streak_info)

                    if view == "history":
                        filters = await main.eval(
                            "[...document.querySelectorAll('[data-history-session-filter]')]"
                            ".map(el => el.dataset.historySessionFilter)"
                        )
                        entry_count = await main.eval("document.querySelectorAll('[data-history-entry]').length")
                        if "edited" in filters:
                            raise MediaCaptureError("History UI unexpectedly contains 'edited' filter")
                        if entry_count != len(SYNTHETIC_CLIPS):
                            raise MediaCaptureError(
                                f"Expected exactly {len(SYNTHETIC_CLIPS)} unique History entries, observed {entry_count}"
                            )

                    if view == "settings":
                        body_text = await main.eval("document.body.innerText")
                        lower = body_text.lower()
                        if "clean prompt" in lower:
                            raise MediaCaptureError("Settings UI unexpectedly contains 'Clean Prompt'")
                        if "final period" not in lower or "line breaks" not in lower:
                            raise MediaCaptureError("Settings UI missing current Text toggles")
                        selected_appearance = await main.eval(
                            "document.querySelector('[aria-label=\"Appearance\"] .settings-segment.selected')"
                            "?.textContent?.trim() || ''"
                        )
                        if selected_appearance != theme:
                            raise MediaCaptureError(
                                f"Settings Appearance mismatch: expected {theme!r}, observed {selected_appearance!r}"
                            )

                    shot = await main.send("Page.captureScreenshot", {"format": "png", "fromSurface": True})
                    png_bytes = base64.b64decode(shot["data"])
                    target_path = out_dir / filename
                    target_path.write_bytes(png_bytes)
                    with Image.open(target_path) as img:
                        captured[f"{view}{suffix}"] = {"file": filename, "size": list(img.size), "bytes": len(png_bytes)}
        finally:
            await main.send("Emulation.clearDeviceMetricsOverride", {})

    for theme, suffix in (("light", ""), ("dark", "-dark")):
        hero_name = f"eve-hero{suffix}.png"
        hero_path = out_dir / hero_name
        compose_hero_image(
            out_dir / f"eve-insights{suffix}.png",
            out_dir / f"eve-home{suffix}.png",
            out_dir / f"eve-history{suffix}.png",
            hero_path,
            theme=theme,
        )
        with Image.open(hero_path) as hero_img:
            captured[f"hero{suffix}"] = {"file": hero_name, "size": list(hero_img.size), "bytes": hero_path.stat().st_size}
    return captured


def build_clip_metadata(item: dict, wav_path: Path, duration_s: float) -> dict:
    """Build a clip dictionary compatible with hosted.capture and score.trial_record."""
    return {
        **item,
        "audio": str(wav_path),
        "duration_s": duration_s,
        "sha256": hashlib.sha256(wav_path.read_bytes()).hexdigest(),
        "reference": item["text"],
        "entities": [],
    }


def reset_eve_profile(root: Path) -> Path:
    """Clear the Eve QA profile so History and settings start clean while preserving root/hf cache."""
    profile = root / "profile" / "Eve"
    if profile.exists():
        last_error: OSError | None = None
        for attempt in range(10):
            try:
                shutil.rmtree(profile)
                last_error = None
                break
            except FileNotFoundError:
                last_error = None
                break
            except OSError as exc:
                last_error = exc
                time.sleep(0.2 * (attempt + 1))
        if profile.exists():
            raise MediaCaptureError(f"Could not reset Eve profile directory: {last_error}")
    hosted.candidate_settings(profile)
    settings_path = profile / "settings.json"
    seeded_settings = json.loads(settings_path.read_text(encoding="utf-8"))
    seeded_settings.update({"checkForUpdates": False, "appendPeriod": True})
    settings_path.write_text(json.dumps(seeded_settings, indent=2), encoding="utf-8")
    return profile


async def run(args: argparse.Namespace) -> None:
    root = args.root.resolve()
    install = args.install.resolve()
    out_dir = args.out_dir.resolve()
    runner_temp = Path(os.environ["RUNNER_TEMP"]).resolve()

    if (root == runner_temp or not root.is_relative_to(runner_temp)
            or install == root or not install.is_relative_to(root)
            or not out_dir.is_relative_to(root)):
        raise SystemExit("Scratch, install, and output paths must reside inside a unique RUNNER_TEMP directory")

    (root / "runtime-temp").mkdir(parents=True, exist_ok=True)
    tts_dir = root / "tts"
    tts_dir.mkdir(parents=True, exist_ok=True)
    out_dir.mkdir(parents=True, exist_ok=True)

    clips: list[dict] = []
    for item in SYNTHETIC_CLIPS:
        wav_path = tts_dir / f"{item['id']}.wav"
        duration_s = synthesize_tts_wav(item["text"], wav_path, tts_dir)
        clips.append(build_clip_metadata(item, wav_path, duration_s))

    reset_eve_profile(root)

    win32 = Win32DesktopHelper()
    notepad_diagnostics = None
    try:
        demo_info = await record_demo_with_notepad(root, install, clips[0], out_dir, win32)
    except NotepadAttemptError as exc:
        notepad_diagnostics = exc.diagnostics
        print(f"Notepad demo fallback triggered ({type(exc).__name__}: {exc})", flush=True)
        demo_info = await record_demo_with_fallback_editor(root, install, clips[0], out_dir, win32)
        demo_info["notepad_fallback_reason"] = str(exc)
        demo_info["notepad_diagnostics"] = notepad_diagnostics
    except (MediaCaptureError, hosted.FixtureUnavailable, OSError, TimeoutError) as exc:
        print(f"Notepad demo fallback triggered ({type(exc).__name__}: {exc})", flush=True)
        demo_info = await record_demo_with_fallback_editor(root, install, clips[0], out_dir, win32)
        demo_info["notepad_fallback_reason"] = f"{type(exc).__name__}: {exc}"

    # Reset the QA profile after demo/overlay runs so history.db has zero duplicate entries.
    reset_eve_profile(root)
    overlay_info = await capture_overlay_pill(root, install, clips[0], out_dir)
    reset_eve_profile(root)
    seeded_finals = await seed_history(root, install, [*clips[1:], clips[0]])
    screenshots = await capture_screenshots(root, install, clips[0], out_dir)
    screenshots["overlay"] = overlay_info

    manifest = {
        "version": os.environ.get("VERIFIED_VERSION"),
        "demo": demo_info,
        "seeded_count": len(seeded_finals),
        "screenshots": screenshots,
    }
    (out_dir / "capture-manifest.json").write_text(json.dumps(manifest, indent=2) + "\n", encoding="utf-8")


def main() -> int:
    if (os.name != "nt" or os.environ.get("GITHUB_ACTIONS") != "true"
            or os.environ.get("RUNNER_ENVIRONMENT") != "github-hosted"
            or os.environ.get("GITHUB_EVENT_NAME") not in {"workflow_dispatch", "pull_request"}
            or os.environ.get("GITHUB_REPOSITORY") != "burntcookiedough/eve-windows-dictation"):
        raise SystemExit("Site media capture requires the repository's disposable hosted Windows runner")

    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--root", type=Path, required=True)
    parser.add_argument("--install", type=Path, required=True)
    parser.add_argument("--out-dir", type=Path, required=True)
    args = parser.parse_args()
    asyncio.run(run(args))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
