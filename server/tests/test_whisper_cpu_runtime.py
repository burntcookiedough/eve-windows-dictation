"""Focused checks for Torch-free Whisper setup and CTranslate2 cleanup."""

from __future__ import annotations

import builtins
import importlib
from pathlib import Path
from types import SimpleNamespace

import numpy as np
import pytest

from config import Settings
from transcription.types import TranscribeOptions
import transcription.engines.whisper as whisper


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
    ("content_frames", "expected"),
    [
        (0, None),
        (-1, None),
        (1, 1000),
        (197, 1000),
        (400, 1000),
        (401, 1000),
        (663, 1000),
        (900, 1000),
        (901, 1500),
        (2400, 2500),
        (2401, None),
    ],
)
def test_short_window_target_frames_rounds_up_with_min_tail_padding(
    content_frames: int,
    expected: int | None,
) -> None:
    assert whisper._short_window_target_frames(content_frames) == expected


@pytest.mark.parametrize(
    ("model_name", "expected"),
    [
        ("small", True),
        ("small.en", True),
        ("Small", True),
        ("Systran/faster-whisper-small", True),
        ("Systran/faster-whisper-small.en", True),
        ("base", False),
        ("base.en", False),
        ("Systran/faster-whisper-base", False),
        ("Systran/faster-whisper-base.en", False),
        ("large-v3-turbo", False),
        ("mobiuslabsgmbh/faster-whisper-large-v3-turbo", False),
        ("medium", False),
        ("large-v3", False),
        ("tiny", False),
        ("tiny.en", False),
        ("Systran/faster-distil-whisper-small.en", False),
        ("custom", False),
        ("C:/Users/destiny/models/small", False),
    ],
)
def test_is_short_window_model_allows_only_measured_models(
    model_name: str,
    expected: bool,
) -> None:
    assert whisper._is_short_window_model(model_name) is expected


def _build_short_window_fake_engine(
    tmp_path: Path,
    monkeypatch,
    *,
    model_name: str = "small",
    device: str = "cpu",
    is_multilingual: bool = True,
    language: str = "en",
    without_timestamps: bool = True,
    vad_filter: bool = True,
    feature_frames: int = 664,
):
    model_path = tmp_path / f"{model_name}-model"
    model_path.mkdir(parents=True, exist_ok=True)
    recorded: dict[str, object] = {
        "feature_calls": 0,
        "encode_arrays": [],
        "generate_calls": [],
        "transcribe_calls": [],
        "restore_calls": [],
    }
    raw_features = np.linspace(-1.75, 0.25, 80 * feature_frames, dtype=np.float32).reshape(
        80, feature_frames
    )

    class FakeFeatureExtractor:
        nb_max_frames = 3000
        hop_length = 160
        sampling_rate = 16000

        def __call__(self, audio: np.ndarray) -> np.ndarray:
            recorded["feature_calls"] = int(recorded["feature_calls"]) + 1
            recorded["feature_audio_len"] = len(audio)
            return raw_features

    class FakeWhisperModel:
        def __init__(self, *_args, **_kwargs) -> None:
            self.model = SimpleNamespace(
                device=device,
                is_multilingual=is_multilingual,
                unload_model=lambda: None,
            )
            self.hf_tokenizer = object()
            self.feature_extractor = FakeFeatureExtractor()

        def encode(self, features: np.ndarray):
            recorded["encode_arrays"].append(features.copy())
            return "fake-encoder-output"

        def generate_segments(
            self,
            features: np.ndarray,
            tokenizer,
            options,
            log_progress: bool,
            *,
            encoder_output=None,
        ):
            recorded["generate_calls"].append(
                {
                    "features_shape": features.shape,
                    "tokenizer": tokenizer,
                    "options": options,
                    "log_progress": log_progress,
                    "encoder_output": encoder_output,
                }
            )
            return [
                SimpleNamespace(
                    text=" hello world",
                    avg_logprob=-0.2,
                    start=0.0,
                    end=2.5,
                    words=(),
                )
            ]

        def transcribe(self, audio, **kwargs):
            recorded["transcribe_calls"].append((len(audio), kwargs))
            return [SimpleNamespace(text=" fallback", avg_logprob=-0.3, end=1.0)], SimpleNamespace()

    monkeypatch.setattr(whisper, "WhisperModel", FakeWhisperModel)
    monkeypatch.setattr(whisper, "_get_vram_used_gb", lambda: None)
    engine = whisper.WhisperEngine(
        Settings.model_construct(
            whisper_model=str(model_path),
            whisper_device=device,
            whisper_compute_type="int8" if device == "cpu" else "float16",
            whisper_language=language,
            whisper_beam_size=1,
            whisper_temperature=0.0,
            whisper_condition_on_previous_text=False,
            whisper_without_timestamps=without_timestamps,
            whisper_vad_filter=vad_filter,
            whisper_vad_min_silence_duration_ms=400,
            whisper_vad_speech_pad_ms=200,
            whisper_vad_threshold=0.5,
        )
    )
    engine._model_name = model_name
    return engine, raw_features, recorded


def _patch_faster_whisper_helpers(
    monkeypatch,
    recorded: dict[str, object],
    *,
    speech_chunks: list[dict[str, int]] | None,
) -> None:
    import faster_whisper.transcribe as fw_transcribe
    import faster_whisper.vad as fw_vad

    class FakeTokenizer:
        def __init__(self, hf_tokenizer, multilingual: bool, *, task: str, language: str) -> None:
            self.hf_tokenizer = hf_tokenizer
            self.multilingual = multilingual
            self.task = task
            self.language = language

    monkeypatch.setattr(fw_transcribe, "Tokenizer", FakeTokenizer)
    monkeypatch.setattr(fw_transcribe, "get_suppressed_tokens", lambda _tok, tokens: list(tokens))

    def fake_restore(segments, chunks, sampling_rate):
        recorded["restore_calls"].append((list(chunks), sampling_rate))
        return segments

    monkeypatch.setattr(fw_transcribe, "restore_speech_timestamps", fake_restore)
    monkeypatch.setattr(
        fw_vad,
        "get_speech_timestamps",
        lambda _audio, _vad_options: [] if speech_chunks is None else speech_chunks,
    )
    monkeypatch.setattr(
        fw_vad,
        "collect_chunks",
        lambda audio, chunks: ([audio[c["start"] : c["end"]] for c in chunks] or [np.zeros(0, dtype=np.float32)], chunks),
    )


def test_short_cpu_window_encodes_min_padded_bucket_and_restores_vad_timestamps(
    tmp_path: Path,
    monkeypatch,
) -> None:
    engine, raw_features, recorded = _build_short_window_fake_engine(
        tmp_path,
        monkeypatch,
        feature_frames=198,
    )
    # A ~2 s post-VAD tail, the shape that looped on a 500-frame window.
    speech_chunks = [{"start": 1600, "end": 33120}]
    _patch_faster_whisper_helpers(monkeypatch, recorded, speech_chunks=speech_chunks)

    result = engine.create_session().transcribe(
        np.ones(48000, dtype=np.float32),
        hotwords="Eve",
    )

    assert result.text == "hello world"
    assert recorded["transcribe_calls"] == []
    assert recorded["feature_audio_len"] == 31520
    assert len(recorded["encode_arrays"]) == 1
    padded = recorded["encode_arrays"][0]
    assert padded.shape == (80, 1000)
    np.testing.assert_allclose(padded[:, :197], raw_features[:, :197])
    expected_pad_value = float(raw_features[:, :197].min())
    assert expected_pad_value < 0.0
    np.testing.assert_allclose(padded[:, 197:], expected_pad_value)
    assert len(recorded["generate_calls"]) == 1
    gen_call = recorded["generate_calls"][0]
    assert gen_call["features_shape"] == (80, 198)
    assert gen_call["encoder_output"] == "fake-encoder-output"
    assert gen_call["tokenizer"].language == "en"
    assert gen_call["options"].without_timestamps is True
    assert gen_call["options"].hotwords == "Eve"
    assert recorded["restore_calls"] == [(speech_chunks, 16000)]


def test_short_cpu_window_returns_empty_on_vad_silence_without_encoding(
    tmp_path: Path,
    monkeypatch,
) -> None:
    engine, _raw_features, recorded = _build_short_window_fake_engine(tmp_path, monkeypatch)
    _patch_faster_whisper_helpers(monkeypatch, recorded, speech_chunks=[])

    result = engine.create_session().transcribe(np.zeros(16000, dtype=np.float32))

    assert result.text == ""
    assert result.confidence == 0.0
    assert result.last_speech_end is None
    assert recorded["encode_arrays"] == []
    assert recorded["transcribe_calls"] == []


@pytest.mark.parametrize(
    ("setup_kwargs", "call_options", "audio_samples"),
    [
        ({"device": "cuda"}, TranscribeOptions(), 16000),
        ({"model_name": "large-v3-turbo"}, TranscribeOptions(), 16000),
        ({"model_name": "tiny"}, TranscribeOptions(), 16000),
        ({"model_name": "medium"}, TranscribeOptions(), 16000),
        ({"model_name": "Systran/faster-distil-whisper-small.en"}, TranscribeOptions(), 16000),
        ({"model_name": "unlisted-custom-model"}, TranscribeOptions(), 16000),
        ({"without_timestamps": False}, TranscribeOptions(), 16000),
        ({}, TranscribeOptions(without_timestamps=False), 16000),
        ({}, TranscribeOptions(word_timestamps=True), 16000),
        ({"is_multilingual": True, "language": ""}, TranscribeOptions(), 16000),
        ({"vad_filter": False, "feature_frames": 2402}, TranscribeOptions(), 24 * 16000 + 160),
        ({"vad_filter": True, "feature_frames": 2402}, TranscribeOptions(), 24 * 16000 + 160),
    ],
)
def test_short_cpu_window_falls_back_to_model_transcribe_when_ineligible(
    tmp_path: Path,
    monkeypatch,
    setup_kwargs: dict[str, object],
    call_options: TranscribeOptions,
    audio_samples: int,
) -> None:
    engine, _raw_features, recorded = _build_short_window_fake_engine(
        tmp_path, monkeypatch, **setup_kwargs
    )
    _patch_faster_whisper_helpers(
        monkeypatch, recorded, speech_chunks=[{"start": 0, "end": audio_samples}]
    )

    result = engine.create_session().transcribe(
        np.ones(audio_samples, dtype=np.float32),
        options=call_options,
    )

    assert result.text == "fallback"
    assert recorded["feature_calls"] == 0
    assert recorded["encode_arrays"] == []
    assert len(recorded["transcribe_calls"]) == 1


def test_short_cpu_window_uses_short_path_when_vad_trims_long_audio_below_limit(
    tmp_path: Path,
    monkeypatch,
) -> None:
    engine, _raw_features, recorded = _build_short_window_fake_engine(
        tmp_path,
        monkeypatch,
        feature_frames=664,
    )
    _patch_faster_whisper_helpers(
        monkeypatch, recorded, speech_chunks=[{"start": 0, "end": 106080}]
    )

    result = engine.create_session().transcribe(np.ones(28 * 16000, dtype=np.float32))

    assert result.text == "hello world"
    assert recorded["feature_calls"] == 1
    assert recorded["feature_audio_len"] == 106080
    assert len(recorded["encode_arrays"]) == 1
    assert recorded["encode_arrays"][0].shape == (80, 1000)
    assert recorded["transcribe_calls"] == []


@pytest.mark.parametrize(
    "model_name",
    [
        "small",
        "small.en",
        "Systran/faster-whisper-small",
        "Systran/faster-whisper-small.en",
    ],
)
def test_short_cpu_window_runs_for_every_allowlisted_model(
    tmp_path: Path,
    monkeypatch,
    model_name: str,
) -> None:
    engine, _raw_features, recorded = _build_short_window_fake_engine(
        tmp_path,
        monkeypatch,
        model_name=model_name,
        vad_filter=False,
    )
    _patch_faster_whisper_helpers(monkeypatch, recorded, speech_chunks=None)

    result = engine.create_session().transcribe(np.ones(16000, dtype=np.float32))

    assert result.text == "hello world"
    assert recorded["feature_calls"] == 1
    assert len(recorded["encode_arrays"]) == 1
    assert recorded["transcribe_calls"] == []


@pytest.mark.parametrize(
    "model_name",
    ["base", "base.en", "Systran/faster-whisper-base", "Systran/faster-whisper-base.en"],
)
def test_short_cpu_window_excludes_base_models_and_uses_30s_path(
    tmp_path: Path,
    monkeypatch,
    model_name: str,
) -> None:
    engine, _raw_features, recorded = _build_short_window_fake_engine(
        tmp_path,
        monkeypatch,
        model_name=model_name,
        vad_filter=False,
    )
    _patch_faster_whisper_helpers(monkeypatch, recorded, speech_chunks=None)

    result = engine.create_session().transcribe(np.ones(16000, dtype=np.float32))

    assert result.text == "fallback"
    assert recorded["feature_calls"] == 0
    assert recorded["encode_arrays"] == []
    assert len(recorded["transcribe_calls"]) == 1


@pytest.mark.parametrize(
    "fake_segments",
    [
        [
            SimpleNamespace(
                text=" followed him closely to form a quadrille " * 10,
                avg_logprob=-0.2,
                start=0.0,
                end=2.5,
                words=(),
            )
        ],
        [
            SimpleNamespace(
                text=" hello world",
                avg_logprob=-0.2,
                compression_ratio=3.0,
                start=0.0,
                end=2.5,
                words=(),
            )
        ],
        [
            SimpleNamespace(
                text=" normal first segment",
                avg_logprob=-0.2,
                compression_ratio=1.1,
                start=0.0,
                end=1.0,
                words=(),
            ),
            SimpleNamespace(
                text=" repeat phrase " * 15,
                avg_logprob=-0.2,
                start=1.0,
                end=2.5,
                words=(),
            ),
        ],
    ],
)
def test_short_cpu_window_falls_back_to_30s_path_on_high_compression_ratio(
    tmp_path: Path,
    monkeypatch,
    fake_segments: list[SimpleNamespace],
) -> None:
    engine, _raw_features, recorded = _build_short_window_fake_engine(
        tmp_path,
        monkeypatch,
        feature_frames=198,
    )
    speech_chunks = [{"start": 1600, "end": 33120}]
    _patch_faster_whisper_helpers(monkeypatch, recorded, speech_chunks=speech_chunks)
    monkeypatch.setattr(
        engine._model,
        "generate_segments",
        lambda *_args, **_kwargs: iter(fake_segments),
    )

    result = engine.create_session().transcribe(np.ones(48000, dtype=np.float32))

    assert result.text == "fallback"
    assert len(recorded["encode_arrays"]) == 1
    assert len(recorded["transcribe_calls"]) == 1
    assert recorded["restore_calls"] == []


def test_short_cpu_window_allows_english_only_model_without_explicit_language(
    tmp_path: Path,
    monkeypatch,
) -> None:
    engine, _raw_features, recorded = _build_short_window_fake_engine(
        tmp_path,
        monkeypatch,
        model_name="small.en",
        is_multilingual=False,
        language="",
        vad_filter=False,
    )
    _patch_faster_whisper_helpers(monkeypatch, recorded, speech_chunks=None)

    result = engine.create_session().transcribe(np.ones(16000, dtype=np.float32))

    assert result.text == "hello world"
    assert recorded["transcribe_calls"] == []
    assert recorded["generate_calls"][0]["tokenizer"].language == "en"
