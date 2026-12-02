"""Tests for bounded CUDA model initialization and CPU fallback policy (#167)."""

from __future__ import annotations

from pathlib import Path
import threading
from types import SimpleNamespace

import numpy as np
import pytest

import app as app_module
from config import Settings
import diagnostics
from transcription.contracts import ModelId, SessionId, WhisperConfig
import transcription.engines.whisper as whisper
import transcription.factory as factory_module
from transcription.faster_whisper_adapter import FasterWhisperAdapter
from transcription.model_download import get_model_download_state
from transcription.model_runtime import ModelRuntime


def _health_endpoint():
    app = app_module.create_app()
    for route in app.routes:
        if getattr(route, "path", None) == "/health" and "GET" in route.methods:
            return route.endpoint
    raise AssertionError("GET /health route not found")


def _fake_segment(text: str = "hello world"):
    return SimpleNamespace(text=text, avg_logprob=-0.1, end=1.0, start=0.0, words=())


@pytest.mark.parametrize(
    ("error_message", "expected_code", "expected_warning", "expected_reason"),
    [
        (
            "Library cublas64_12.dll is not found or cannot be loaded",
            "cuda_dll_missing",
            "cuda_dll_missing",
            "CUDA runtime DLLs are missing; running on CPU.",
        ),
        (
            "CUDA failed with error out of memory",
            "cuda_oom",
            "cuda_unavailable",
            "GPU memory was insufficient to load the speech model; running on CPU.",
        ),
        (
            "CUDA driver version is insufficient for CUDA runtime version",
            "cuda_driver_too_old",
            "nvidia_driver_old",
            "NVIDIA driver is too old for CUDA; running on CPU.",
        ),
    ],
)
def test_whisper_engine_falls_back_to_cpu_on_cuda_constructor_errors(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    error_message: str,
    expected_code: str,
    expected_warning: str,
    expected_reason: str,
) -> None:
    model_path = tmp_path / "local-model"
    model_path.mkdir()
    calls: list[tuple[str, str]] = []

    class FakeWhisperModel:
        def __init__(self, _source: str, *, device: str, compute_type: str, **_kwargs: object) -> None:
            calls.append((device, compute_type))
            if device != "cpu":
                raise RuntimeError(error_message)
            self.model = SimpleNamespace(device="cpu")

        def transcribe(self, _audio, **_kwargs):
            return [_fake_segment("cpu fallback works")], None

    monkeypatch.setattr(whisper, "WhisperModel", FakeWhisperModel)
    monkeypatch.setattr(whisper, "_get_vram_used_gb", lambda: 4.5)

    engine = whisper.WhisperEngine(
        Settings.model_construct(
            whisper_model=str(model_path),
            whisper_device="cuda",
            whisper_compute_type="float16",
        )
    )

    assert calls == [("cuda", "float16"), ("cpu", "auto")]
    info = engine.engine_info
    assert info.device == "cpu"
    assert info.compute_type == "auto"
    assert info.cuda_active is False
    assert info.vram_used_gb is None
    assert info.fallback_code == expected_code
    assert info.fallback_warning_code == expected_warning
    assert info.fallback_reason == expected_reason
    assert get_model_download_state()["status"] == "ready"

    session = engine.create_session()
    result = session.transcribe(np.zeros(1600, dtype=np.float32))
    assert result.text == "cpu fallback works"


def test_whisper_engine_bounds_hung_cuda_constructor_and_unloads_late_model(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    model_path = tmp_path / "local-model"
    model_path.mkdir()
    cuda_entered = threading.Event()
    release_cuda = threading.Event()
    late_unloaded = threading.Event()
    calls: list[tuple[str, str]] = []

    class HangingCudaWhisperModel:
        def __init__(self, _source: str, *, device: str, compute_type: str, **_kwargs: object) -> None:
            calls.append((device, compute_type))
            if device != "cpu":
                cuda_entered.set()
                assert release_cuda.wait(timeout=5.0)
                self.model = SimpleNamespace(
                    device="cuda",
                    unload_model=lambda: late_unloaded.set(),
                )
                return
            self.model = SimpleNamespace(device="cpu")

        def transcribe(self, _audio, **_kwargs):
            return [_fake_segment("bounded timeout fallback")], None

    monkeypatch.setattr(whisper, "WhisperModel", HangingCudaWhisperModel)
    monkeypatch.setattr(whisper, "_CUDA_LOAD_TIMEOUT_S", 0.05)

    try:
        engine = whisper.WhisperEngine(
            Settings.model_construct(
                whisper_model=str(model_path),
                whisper_device="cuda",
                whisper_compute_type="int8_float16",
            )
        )
    finally:
        release_cuda.set()

    assert cuda_entered.is_set()
    assert calls == [("cuda", "int8_float16"), ("cpu", "auto")]
    info = engine.engine_info
    assert info.device == "cpu"
    assert info.cuda_active is False
    assert info.fallback_code == "cuda_timeout"
    assert info.fallback_warning_code == "cuda_unavailable"
    assert info.fallback_reason == "CUDA initialization timed out; running on CPU."
    assert late_unloaded.wait(timeout=2.0)

    result = engine.create_session().transcribe(np.zeros(1600, dtype=np.float32))
    assert result.text == "bounded timeout fallback"


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("mode", "error_message", "expected_code", "expected_warning", "expected_reason"),
    [
        (
            "raise",
            "Library cublas64_12.dll is not found",
            "cuda_dll_missing",
            "cuda_dll_missing",
            "CUDA runtime DLLs are missing; running on CPU.",
        ),
        (
            "hang",
            "",
            "cuda_timeout",
            "cuda_unavailable",
            "CUDA initialization timed out; running on CPU.",
        ),
        (
            "raise",
            "CUDA failed with error out of memory",
            "cuda_oom",
            "cuda_unavailable",
            "GPU memory was insufficient to load the speech model; running on CPU.",
        ),
        (
            "raise",
            "CUDA driver version is insufficient for CUDA runtime version",
            "cuda_driver_too_old",
            "nvidia_driver_old",
            "NVIDIA driver is too old for CUDA; running on CPU.",
        ),
    ],
)
async def test_runtime_health_diagnostics_and_dictation_reflect_cpu_fallback(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    mode: str,
    error_message: str,
    expected_code: str,
    expected_warning: str,
    expected_reason: str,
) -> None:
    model_path = tmp_path / "local-model"
    model_path.mkdir()
    release_cuda = threading.Event()

    class FakeWhisperModel:
        def __init__(self, _source: str, *, device: str, compute_type: str, **_kwargs: object) -> None:
            if device != "cpu":
                if mode == "hang":
                    release_cuda.wait(timeout=5.0)
                    self.model = SimpleNamespace(device="cuda")
                    return
                raise RuntimeError(error_message)
            self.model = SimpleNamespace(device="cpu")

        def transcribe(self, _audio, **_kwargs):
            return [_fake_segment("dictation accepted")], None

    monkeypatch.setattr(whisper, "WhisperModel", FakeWhisperModel)
    monkeypatch.setattr(whisper, "_CUDA_LOAD_TIMEOUT_S", 0.05)
    monkeypatch.setattr(whisper, "_get_vram_used_gb", lambda: None)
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
            available=True,
            version="551.86",
            minimum_version="525.0",
            meets_minimum=True,
        ),
    )
    monkeypatch.setattr(
        diagnostics,
        "check_vc_redist",
        lambda: diagnostics.VcRedistDiagnostics(required=False),
    )
    monkeypatch.setattr(diagnostics, "_last_diagnostics", None)
    monkeypatch.setattr(diagnostics, "_last_collected_at", None)
    monkeypatch.setattr(diagnostics, "_last_signature", None)

    settings = Settings.model_construct(
        whisper_model=str(model_path),
        whisper_device="cuda",
        whisper_compute_type="float16",
    )
    runtime = ModelRuntime(
        adapter=FasterWhisperAdapter(),
        initial=WhisperConfig(
            model=ModelId(str(model_path)),
            device="cuda",
            compute_type="float16",
        ),
    )
    monkeypatch.setattr(factory_module, "_runtime", runtime)
    monkeypatch.setattr(app_module, "get_model_runtime", lambda: runtime)
    monkeypatch.setattr(app_module, "get_settings", lambda: settings)
    monkeypatch.setattr(
        app_module,
        "get_session_manager",
        lambda: SimpleNamespace(active_count=0, max_sessions=10),
    )
    monkeypatch.setattr(app_module, "registered_gpu_pack_id", lambda: "pack-123")

    try:
        # Prime the diagnostics cache before fallback completes to verify cache invalidation.
        initial_diagnostics = diagnostics.collect_diagnostics(settings)
        assert initial_diagnostics["warnings"] == []

        await runtime.start()
        status = runtime.status()
        assert factory_module.runtime_accepts_sessions(status) is True

        lease = runtime.open_session(SessionId("fallback-session"))
        try:
            transcript = lease.session.transcribe(np.zeros(1600, dtype=np.float32))
            assert transcript.text == "dictation accepted"
        finally:
            lease.close()

        health = await _health_endpoint()()
        assert health["engine"]["status"] == "ready"
        assert "message" not in health["engine"]
        assert health["engine"]["info"]["device"] == "cpu"
        assert health["engine"]["info"]["cuda_active"] is False
        assert health["engine"]["info"]["fallback_code"] == expected_code
        assert health["engine"]["info"]["fallback_reason"] == expected_reason
        assert health["runtime"]["effective_device"] == "cpu"
        assert health["runtime"]["pack_id"] == "pack-123"

        warning_codes = {w["code"]: w["message"] for w in health["diagnostics"]["warnings"]}
        assert warning_codes[expected_warning] == expected_reason
        if expected_warning == "cuda_dll_missing":
            assert health["diagnostics"]["cuda_dlls"]["available"] is False
    finally:
        release_cuda.set()
        await runtime.shutdown()
        monkeypatch.setattr(factory_module, "_runtime", None)


def test_network_error_does_not_mask_missing_model_as_cuda_fallback(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    calls: list[str] = []

    class NetworkFailingWhisperModel:
        def __init__(self, _source: str, *, device: str, **_kwargs: object) -> None:
            calls.append(device)
            raise RuntimeError("ConnectionError: TLS handshake failed")

    monkeypatch.setattr(whisper, "WhisperModel", NetworkFailingWhisperModel)
    monkeypatch.setattr(
        whisper,
        "get_repo_cache_status",
        lambda _repo: SimpleNamespace(
            status="ready",
            snapshot_path="cache/snapshot",
            repo_path="cache/repo",
            missing_files=[],
            partial_files=[],
        ),
    )

    with pytest.raises(RuntimeError, match="ConnectionError"):
        whisper.WhisperEngine(
            Settings.model_construct(
                whisper_model="small",
                whisper_device="cuda",
                whisper_compute_type="float16",
            )
        )

    assert calls == ["cuda", "cuda"]
    assert get_model_download_state()["status"] == "error"
    assert get_model_download_state()["detail"] == "download failed: network error"
