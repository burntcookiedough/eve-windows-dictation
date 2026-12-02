"""Tests for typed CUDA model-load errors, health error_code, and session overrides (#167)."""

from __future__ import annotations

import json
from pathlib import Path
from types import SimpleNamespace

import pytest

import app as app_module
import config as config_module
import diagnostics
from transcription.engines import whisper
from transcription.errors import CudaLoadError
from transcription.factory import (
    init_model_runtime,
    runtime_status_to_engine_payload,
    shutdown_model_runtime,
)
from transcription.faster_whisper_adapter import FasterWhisperAdapter
from transcription.model_download import DownloadDiskPreflightError


def _make_settings(
    model_path: Path,
    *,
    device: str = "cuda",
    compute_type: str = "float16",
) -> SimpleNamespace:
    return SimpleNamespace(
        whisper_model=str(model_path),
        whisper_device=device,
        whisper_compute_type=compute_type,
        whisper_language="en",
        whisper_beam_size=1,
        whisper_temperature=0.0,
        whisper_condition_on_previous_text=False,
        whisper_without_timestamps=True,
        whisper_vad_filter=True,
        whisper_vad_min_silence_duration_ms=500,
        whisper_vad_speech_pad_ms=200,
        whisper_vad_threshold=0.5,
    )


@pytest.mark.parametrize(
    ("raw_error", "expected_code", "expected_message_fragment"),
    [
        (
            "Library cublas64_12.dll is not found or cannot be loaded",
            "cuda_dll_missing",
            "CUDA runtime DLLs are missing",
        ),
        (
            "Could not load library cudnn_ops64_9.dll",
            "cuda_dll_missing",
            "CUDA runtime DLLs are missing",
        ),
        (
            "CUDA failed with error out of memory",
            "cuda_unavailable",
            "could not initialize the CUDA runtime",
        ),
        (
            "CUDA driver version is insufficient for CUDA runtime version",
            "cuda_unavailable",
            "could not initialize the CUDA runtime",
        ),
        (
            "CUDA driver returned invalid argument",
            "cuda_unavailable",
            "could not initialize the CUDA runtime",
        ),
        (
            "cuBLAS failed with status CUBLAS_STATUS_ALLOC_FAILED",
            "cuda_unavailable",
            "could not initialize the CUDA runtime",
        ),
    ],
)
def test_whisper_engine_classifies_cuda_load_failures_with_typed_error(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    raw_error: str,
    expected_code: str,
    expected_message_fragment: str,
) -> None:
    model_dir = tmp_path / "cached-model"
    model_dir.mkdir()

    class FailingWhisperModel:
        def __init__(self, *_args, **_kwargs) -> None:
            raise RuntimeError(raw_error)

    monkeypatch.setattr(whisper, "WhisperModel", FailingWhisperModel)

    with pytest.raises(CudaLoadError) as exc_info:
        whisper.WhisperEngine(_make_settings(model_dir, device="cuda"))

    assert exc_info.value.code == expected_code
    assert expected_message_fragment in str(exc_info.value)


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("raw_error", "expected_code", "expected_message_fragment", "retry"),
    [
        (
            "Library cublas64_12.dll is not found or cannot be loaded at C:/secret/path",
            "cuda_dll_missing",
            "CUDA runtime DLLs are missing",
            False,
        ),
        (
            "CUDA driver returned invalid argument on C:/secret/path",
            "cuda_unavailable",
            "could not initialize the CUDA runtime",
            False,
        ),
        (
            "Unable to open file 'model.bin' in model '{model}'",
            "preparation_failed",
            "could not be prepared",
            False,
        ),
        (
            "CUDA failed with error out of memory",
            "cuda_unavailable",
            "could not initialize the CUDA runtime",
            True,
        ),
        (
            "Library cublas64_12.dll is not found or cannot be loaded",
            "cuda_dll_missing",
            "CUDA runtime DLLs are missing",
            True,
        ),
    ],
)
async def test_health_exposes_engine_error_code_for_model_load_failures(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    raw_error: str,
    expected_code: str,
    expected_message_fragment: str,
    retry: bool,
) -> None:
    model_dir = tmp_path / "cuda-model"
    model_dir.mkdir()
    cache_only_calls: list[bool] = []

    class FailingWhisperModel:
        def __init__(self, model: str, *, local_files_only: bool = False, **_kwargs) -> None:
            cache_only_calls.append(local_files_only)
            if retry and not local_files_only:
                raise RuntimeError("TLS certificate verify failed")
            raise RuntimeError(raw_error.format(model=model))

    monkeypatch.setattr(whisper, "WhisperModel", FailingWhisperModel)
    monkeypatch.setattr(
        diagnostics,
        "check_cuda_capability",
        lambda device: diagnostics.CudaDiagnostics(available=True, device=device, name="Test GPU"),
    )
    monkeypatch.setattr(
        diagnostics,
        "check_ctranslate2_cuda_dlls",
        lambda: diagnostics.CudaDllDiagnostics(available=True, detail="ok"),
    )
    monkeypatch.setattr(
        diagnostics,
        "check_nvidia_driver",
        lambda: diagnostics.NvidiaDriverDiagnostics(
            available=True, version="560.0", minimum_version="525.0", meets_minimum=True
        ),
    )
    monkeypatch.setattr(
        diagnostics,
        "check_vc_redist",
        lambda: diagnostics.VcRedistDiagnostics(required=False),
    )

    settings = _make_settings(model_dir, device="cuda")
    await shutdown_model_runtime()
    runtime = init_model_runtime(settings, adapter=FasterWhisperAdapter())
    try:
        with pytest.raises(RuntimeError) as failure:
            await runtime.start()
        assert type(failure.value) is (CudaLoadError if expected_code.startswith("cuda_") else RuntimeError)
        assert cache_only_calls == ([False, True] if retry else [False])

        engine_payload = runtime_status_to_engine_payload(runtime.status())
        assert engine_payload["status"] == "error"
        assert engine_payload["error_code"] == expected_code
        assert engine_payload["pending"]["error_code"] == expected_code
        assert expected_message_fragment in engine_payload["message"]
        assert "secret/path" not in engine_payload["message"]
        assert "cuda-model" not in engine_payload["message"]

        monkeypatch.setattr(app_module, "get_settings", lambda: settings)
        monkeypatch.setattr(app_module, "get_model_runtime", lambda: runtime)
        monkeypatch.setattr(
            app_module,
            "get_session_manager",
            lambda: SimpleNamespace(active_count=0, max_sessions=10),
        )

        fastapi_app = app_module.create_app()
        health_endpoint = next(
            route.endpoint
            for route in fastapi_app.routes
            if getattr(route, "path", None) == "/health"
        )
        health = await health_endpoint()

        assert health["engine"]["status"] == "error"
        assert health["engine"]["error_code"] == expected_code
        assert health["engine"]["pending"]["error_code"] == expected_code
        assert expected_message_fragment in health["engine"]["message"]
        assert health["runtime"]["effective_device"] is None
    finally:
        await shutdown_model_runtime()


def test_network_error_preserves_local_cache_retry_and_detail(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    calls: list[dict[str, object]] = []

    class NetworkFailingModel:
        def __init__(self, model_arg: str, **kwargs) -> None:
            calls.append({"model": model_arg, **kwargs})
            raise RuntimeError("LocalEntryNotFoundError: model not cached")

    monkeypatch.setattr(whisper, "WhisperModel", NetworkFailingModel)
    monkeypatch.setattr(
        whisper,
        "_download_repo",
        lambda _repo_id: (_ for _ in ()).throw(RuntimeError("TLS certificate verify failed")),
    )
    monkeypatch.setattr(
        whisper,
        "get_repo_cache_status",
        lambda repo_id: SimpleNamespace(
            status="missing",
            cached=False,
            detail="missing",
            snapshot_path=None,
            repo_path=None,
            missing_files=["model.bin"],
            partial_files=[],
        ),
    )
    monkeypatch.setattr(whisper, "check_download_disk_space", lambda *_args, **_kwargs: None)
    monkeypatch.setattr(whisper, "get_cached_required_bytes", lambda _repo_id: 0)

    settings = SimpleNamespace(
        whisper_model="small",
        whisper_device="cuda",
        whisper_compute_type="float16",
        whisper_language="en",
        whisper_beam_size=1,
        whisper_temperature=0.0,
        whisper_condition_on_previous_text=False,
        whisper_without_timestamps=True,
        whisper_vad_filter=True,
        whisper_vad_min_silence_duration_ms=500,
        whisper_vad_speech_pad_ms=200,
        whisper_vad_threshold=0.5,
    )

    with pytest.raises(RuntimeError, match="LocalEntryNotFoundError") as exc_info:
        whisper.WhisperEngine(settings)

    assert not isinstance(exc_info.value, CudaLoadError)
    assert isinstance(exc_info.value.__cause__, RuntimeError)
    assert "TLS certificate verify failed" in str(exc_info.value.__cause__)
    assert calls == [
        {
            "model": "small",
            "device": "cuda",
            "compute_type": "float16",
            "local_files_only": True,
        }
    ]


def test_session_cpu_env_overrides_leave_saved_settings_untouched(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    settings_path = tmp_path / "server-settings.json"
    saved = {
        "whisper_model": "large-v3-turbo",
        "whisper_device": "cuda",
        "whisper_compute_type": "float16",
    }
    settings_path.write_text(json.dumps(saved, indent=2), encoding="utf-8")

    monkeypatch.setenv("MURMUR_SETTINGS_FILE", str(settings_path))
    monkeypatch.setenv("MURMUR_WHISPER_DEVICE", "cpu")
    monkeypatch.setenv("MURMUR_WHISPER_MODEL", "small")
    monkeypatch.setattr(config_module, "_settings", None)
    try:
        loaded = config_module.get_settings()
        assert loaded.whisper_device == "cpu"
        assert loaded.whisper_model == "small"

        # Persisting an unrelated setting must not overwrite the saved GPU/model preferences.
        config_module.update_settings({"whisper_language": "fr"})
        persisted = json.loads(settings_path.read_text(encoding="utf-8"))
        assert persisted["whisper_model"] == "large-v3-turbo"
        assert persisted["whisper_device"] == "cuda"
        assert persisted["whisper_compute_type"] == "float16"
        assert persisted["whisper_language"] == "fr"
    finally:
        monkeypatch.setattr(config_module, "_settings", None)


@pytest.mark.asyncio
async def test_disk_preflight_failure_reports_preparation_failed_not_cuda(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(
        whisper,
        "get_repo_cache_status",
        lambda repo_id: SimpleNamespace(
            status="missing",
            cached=False,
            detail="missing",
            snapshot_path=None,
            repo_path=None,
            missing_files=["model.bin"],
            partial_files=[],
        ),
    )
    monkeypatch.setattr(
        whisper,
        "check_download_disk_space",
        lambda *_args, **_kwargs: (_ for _ in ()).throw(
            DownloadDiskPreflightError("Not enough free space in C:/synthetic/cuda-model.")
        ),
    )

    settings = SimpleNamespace(
        whisper_model="large-v3-turbo",
        whisper_device="cuda",
        whisper_compute_type="float16",
        whisper_language="en",
        whisper_beam_size=1,
        whisper_temperature=0.0,
        whisper_condition_on_previous_text=False,
        whisper_without_timestamps=True,
        whisper_vad_filter=True,
        whisper_vad_min_silence_duration_ms=500,
        whisper_vad_speech_pad_ms=200,
        whisper_vad_threshold=0.5,
    )
    await shutdown_model_runtime()
    runtime = init_model_runtime(settings, adapter=FasterWhisperAdapter())
    try:
        with pytest.raises(DownloadDiskPreflightError):
            await runtime.start()

        payload = runtime_status_to_engine_payload(runtime.status())
        assert payload["status"] == "error"
        assert payload["error_code"] == "preparation_failed"
        assert payload["pending"]["error_code"] == "preparation_failed"
    finally:
        await shutdown_model_runtime()
