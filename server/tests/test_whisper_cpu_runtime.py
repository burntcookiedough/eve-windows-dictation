"""Focused checks for Torch-free Whisper setup and CTranslate2 cleanup."""

from __future__ import annotations

import builtins
import importlib
from pathlib import Path
from types import SimpleNamespace

import numpy as np
import pytest

from config import Settings
import transcription.engines.whisper as whisper
from transcription.types import TranscribeOptions


def test_whisper_engine_module_imports_without_importing_torch(monkeypatch) -> None:
    original_import = builtins.__import__
    torch_imports: list[str] = []

    def import_without_torch(name, *args, **kwargs):
        if name == "torch" or name.startswith("torch."):
            torch_imports.append(name)
            raise AssertionError("the CPU runtime must not import PyTorch")
        return original_import(name, *args, **kwargs)

    monkeypatch.setattr(builtins, "__import__", import_without_torch)

    importlib.reload(whisper)

    assert torch_imports == []


def test_whisper_shutdown_unloads_ctranslate2_model_and_reports_actual_device(
    tmp_path: Path,
    monkeypatch,
) -> None:
    model_path = tmp_path / "local-model"
    model_path.mkdir()
    unload_calls: list[None] = []

    class FakeWhisperModel:
        def __init__(self, *_args, **_kwargs) -> None:
            self.model = SimpleNamespace(
                device="cuda",
                unload_model=lambda: unload_calls.append(None),
            )

    monkeypatch.setattr(whisper, "WhisperModel", FakeWhisperModel)
    monkeypatch.setattr(whisper, "_get_vram_used_gb", lambda: None)
    engine = whisper.WhisperEngine(
        Settings.model_construct(
            whisper_model=str(model_path),
            whisper_device="cuda",
            whisper_compute_type="float16",
        )
    )

    assert engine.engine_info.cuda_active is True
    engine.shutdown()
    assert unload_calls == [None]


@pytest.mark.parametrize(
    "content_frames,expected",
    [
        (0, None),
        (1, 1000),
        (800, 1000),
        (801, 1200),
        (1400, 1600),
        (2400, 2600),
        (2401, None),
        (3000, None),
    ],
)
def test_short_window_target_frames_boundaries(content_frames: int, expected: int | None) -> None:
    assert whisper._short_window_target_frames(content_frames) == expected


@pytest.mark.parametrize(
    "model_name,device,active_device,expected_short,expected_fast",
    [
        ("small", "cpu", "cpu", True, True),
        ("Systran/faster-whisper-small", "cpu", "cpu", True, True),
        ("small", "cuda", "cuda", False, True),
        ("small.en", "cpu", "cpu", False, False),
        ("base", "cpu", "cpu", False, False),
        ("tiny", "cpu", "cpu", False, False),
        ("medium", "cpu", "cpu", False, False),
        ("large-v3-turbo", "cpu", "cpu", False, False),
    ],
)
def test_short_cpu_window_eligibility_by_model_and_device(
    monkeypatch,
    model_name: str,
    device: str,
    active_device: str,
    expected_short: bool,
    expected_fast: bool,
) -> None:
    class FakeWhisperModel:
        def __init__(self, *_args, **_kwargs) -> None:
            self.model = SimpleNamespace(device=active_device, is_multilingual=True)

    monkeypatch.setattr(whisper, "WhisperModel", FakeWhisperModel)
    monkeypatch.setattr(whisper, "_get_vram_used_gb", lambda: None)
    monkeypatch.setattr(
        whisper,
        "get_repo_cache_status",
        lambda _repo_id: SimpleNamespace(
            status="ready",
            snapshot_path="cached-snapshot",
            repo_path="cached-repo",
            detail="ready",
            missing_files=(),
            partial_files=(),
        ),
    )
    engine = whisper.WhisperEngine(
        Settings.model_construct(
            whisper_model=model_name,
            whisper_device=device,
            whisper_compute_type="auto",
        )
    )
    session = engine.create_session()
    assert session._short_cpu_window is expected_short
    assert session.fast_pause_predecode is expected_fast


def test_local_directory_named_small_never_enables_short_cpu_window(
    tmp_path: Path,
    monkeypatch,
) -> None:
    local_small = tmp_path / "small"
    local_small.mkdir()
    monkeypatch.chdir(tmp_path)

    class FakeWhisperModel:
        def __init__(self, *_args, **_kwargs) -> None:
            self.model = SimpleNamespace(device="cpu", is_multilingual=True)

    monkeypatch.setattr(whisper, "WhisperModel", FakeWhisperModel)
    monkeypatch.setattr(whisper, "_get_vram_used_gb", lambda: None)
    engine = whisper.WhisperEngine(
        Settings.model_construct(
            whisper_model="small",
            whisper_device="cpu",
            whisper_compute_type="auto",
        )
    )
    session = engine.create_session()
    assert session._short_cpu_window is False
    assert session.fast_pause_predecode is False


def _make_fake_short_model(short_segments, fallback_segments):
    encoded_shapes: list[tuple[int, ...]] = []
    transcribe_calls: list[dict] = []
    generate_options: list[object] = []

    class FakeExtractor:
        sampling_rate = 16000
        hop_length = 160

        def __call__(self, audio: np.ndarray) -> np.ndarray:
            frames = len(audio) // self.hop_length
            return np.full((80, frames), -0.75, dtype=np.float32)

    class FakeHfTokenizer:
        def token_to_id(self, token: str) -> int:
            return abs(hash(token)) % 10000

        def encode(self, _text: str, add_special_tokens: bool = False):
            return SimpleNamespace(ids=[1])

        def decode(self, _ids) -> str:
            return ""

        def get_vocab_size(self) -> int:
            return 51865

    class FakeModel:
        def __init__(self) -> None:
            self.model = SimpleNamespace(device="cpu", is_multilingual=True)
            self.feature_extractor = FakeExtractor()
            self.hf_tokenizer = FakeHfTokenizer()

        def encode(self, padded: np.ndarray):
            encoded_shapes.append(tuple(padded.shape))
            return ("encoded", padded.shape)

        def generate_segments(self, features, tokenizer, tx_options, log_progress, encoder_output=None):
            generate_options.append(tx_options)
            return iter(short_segments)

        def transcribe(self, audio, **kwargs):
            transcribe_calls.append(kwargs)
            return iter(fallback_segments), None

    return FakeModel(), encoded_shapes, transcribe_calls, generate_options


@pytest.mark.parametrize("without_timestamps", [True, False])
def test_short_cpu_window_encodes_short_width_for_timed_and_untimed(without_timestamps: bool) -> None:
    short_segs = [
        SimpleNamespace(text=" hello world", avg_logprob=-0.1, start=0.0, end=8.5, compression_ratio=1.1),
    ]
    model, encoded_shapes, transcribe_calls, generate_options = _make_fake_short_model(short_segs, [])
    session = whisper.WhisperSession(
        model,
        whisper.WhisperTranscribeOptions("en", 1, 0.0, False, True, False, {}),
        lambda _: None,
        short_cpu_window=True,
        fast_pause_predecode=True,
    )
    # 5 s audio -> 500 content frames -> 1000-frame minimum bucket (vs 3000 on 30 s path).
    result = session.transcribe(
        np.zeros(5 * 16000, dtype=np.float32),
        options=TranscribeOptions(without_timestamps=without_timestamps),
    )

    assert encoded_shapes == [(80, 1000)]
    assert transcribe_calls == []
    assert generate_options[0].without_timestamps is without_timestamps
    assert result.text == "hello world"
    # Padded-window timestamp (8.5 s) is clamped to the actual 5.0 s audio duration.
    assert result.last_speech_end == 5.0


def test_short_cpu_window_falls_back_on_high_compression_ratio() -> None:
    loop_segs = [
        SimpleNamespace(text=" repeat" * 40, avg_logprob=-0.2, start=0.0, end=4.0, compression_ratio=3.2),
    ]
    clean_segs = [
        SimpleNamespace(text=" clean fallback", avg_logprob=-0.1, start=0.0, end=4.0, compression_ratio=1.0),
    ]
    model, encoded_shapes, transcribe_calls, _ = _make_fake_short_model(loop_segs, clean_segs)
    session = whisper.WhisperSession(
        model,
        whisper.WhisperTranscribeOptions("en", 1, 0.0, False, True, False, {}),
        lambda _: None,
        short_cpu_window=True,
    )

    result = session.transcribe(np.zeros(4 * 16000, dtype=np.float32))

    assert encoded_shapes == [(80, 1000)]
    assert len(transcribe_calls) == 1
    assert result.text == "clean fallback"


def test_short_cpu_window_falls_back_on_empty_speech_drop() -> None:
    clean_segs = [
        SimpleNamespace(text=" recovered speech", avg_logprob=-0.1, start=0.0, end=2.0, compression_ratio=1.0),
    ]
    model, encoded_shapes, transcribe_calls, _ = _make_fake_short_model([], clean_segs)
    session = whisper.WhisperSession(
        model,
        whisper.WhisperTranscribeOptions("en", 1, 0.0, False, True, False, {}),
        lambda _: None,
        short_cpu_window=True,
    )

    result = session.transcribe(np.zeros(2 * 16000, dtype=np.float32))

    assert encoded_shapes == [(80, 1000)]
    assert len(transcribe_calls) == 1
    assert result.text == "recovered speech"


def test_short_cpu_window_bypasses_word_timestamps_and_auto_language() -> None:
    clean_segs = [
        SimpleNamespace(text=" full path", avg_logprob=-0.1, start=0.0, end=2.0, compression_ratio=1.0),
    ]
    model, encoded_shapes, transcribe_calls, _ = _make_fake_short_model([], clean_segs)
    session = whisper.WhisperSession(
        model,
        whisper.WhisperTranscribeOptions("en", 1, 0.0, False, True, False, {}),
        lambda _: None,
        short_cpu_window=True,
    )
    res_words = session.transcribe(
        np.zeros(2 * 16000, dtype=np.float32),
        options=TranscribeOptions(word_timestamps=True),
    )
    assert res_words.text == "full path"
    assert encoded_shapes == []
    assert len(transcribe_calls) == 1

    auto_session = whisper.WhisperSession(
        model,
        whisper.WhisperTranscribeOptions(None, 1, 0.0, False, True, False, {}),
        lambda _: None,
        short_cpu_window=True,
    )
    res_auto = auto_session.transcribe(np.zeros(2 * 16000, dtype=np.float32))
    assert res_auto.text == "full path"
    assert encoded_shapes == []
    assert len(transcribe_calls) == 2
