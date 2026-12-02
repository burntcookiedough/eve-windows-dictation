"""Faster-Whisper engine adapter."""

import logging
import os
import subprocess
import threading
import time
from dataclasses import dataclass
from typing import Callable

from faster_whisper import WhisperModel
from huggingface_hub import snapshot_download
from numpy.typing import NDArray
import numpy as np

from config import Settings
from transcription.base import EngineInfo
from transcription.catalog import FASTER_WHISPER_CATALOG
from transcription.model_download import (
    begin_model_download_progress,
    check_download_disk_space,
    DownloadDiskPreflightError,
    get_cached_required_bytes,
    get_repo_cache_status,
    mark_model_loading,
    track_huggingface_download_progress,
    update_model_download_state,
)
from transcription.types import TranscribeOptions, TranscribeResult, TranscribeSegment, TranscribeWord, resolve_option
from transcription.errors import IncompleteTranscriptionError, VramExhaustedError

logger = logging.getLogger(__name__)

_NETWORK_ERROR_MARKERS = ("TLS", "SSL", "certificate", "ConnectionError", "urlopen")
_CUDA_DLL_ERROR_MARKERS = (
    "cublas",
    "cudart",
    "cufft",
    "cudnn",
    "winerror 126",
    "cannot open shared object",
    "specified module could not be found",
    ".dll",
)
_MODEL_REPO_PREFIX = "Systran/faster-whisper-"
_PUBLIC_BUILTIN_MODELS = {
    str(item.model): item.repo_id for item in FASTER_WHISPER_CATALOG
}
_WHISPER_MODEL_ALLOW_PATTERNS = (
    "config.json",
    "preprocessor_config.json",
    "model.bin",
    "tokenizer.json",
    "vocabulary.*",
)
_NVIDIA_SMI_TIMEOUT_S = 2.0
_CUDA_LOAD_TIMEOUT_S = 30.0
_CPU_SAFE_COMPUTE_TYPES = frozenset({"auto", "int8", "float32"})


@dataclass(frozen=True)
class WhisperTranscribeOptions:
    language: str | None
    beam_size: int
    temperature: float
    condition_on_previous_text: bool
    without_timestamps: bool
    vad_filter: bool
    vad_parameters: dict[str, int | float]


def _iter_exception_chain(exc: BaseException) -> list[BaseException]:
    """Walk exception causes/contexts without raising on None."""
    seen: set[int] = set()
    stack = [exc]
    chain: list[BaseException] = []
    while stack:
        current = stack.pop()
        if current is None:
            continue
        current_id = id(current)
        if current_id in seen:
            continue
        seen.add(current_id)
        chain.append(current)
        stack.append(current.__context__)
        stack.append(current.__cause__)
    return chain


def _is_network_error(exc: BaseException) -> bool:
    """Detect TLS/network errors that local-only loading can recover from."""
    for e in _iter_exception_chain(exc):
        msg = str(e)
        if any(marker.lower() in msg.lower() for marker in _NETWORK_ERROR_MARKERS):
            return True
    return False


def _is_cuda_dll_error(exc: BaseException) -> bool:
    """Detect missing CUDA DLL errors for clearer startup diagnostics."""
    for e in _iter_exception_chain(exc):
        msg = str(e).lower()
        if any(marker in msg for marker in _CUDA_DLL_ERROR_MARKERS):
            return True
    return False


def _classify_cuda_load_failure(exc: BaseException) -> tuple[str, str, str]:
    """Classify a CUDA model load failure into (code, user_message, warning_code)."""
    chain = _iter_exception_chain(exc)
    if any(isinstance(e, TimeoutError) for e in chain):
        return (
            "cuda_timeout",
            "CUDA initialization timed out; running on CPU.",
            "cuda_unavailable",
        )

    text = "\n".join(str(e).lower() for e in chain)
    if "timed out" in text or "timeout" in text:
        return (
            "cuda_timeout",
            "CUDA initialization timed out; running on CPU.",
            "cuda_unavailable",
        )
    if "out of memory" in text or "cuda_error_out_of_memory" in text:
        return (
            "cuda_oom",
            "GPU memory was insufficient to load the speech model; running on CPU.",
            "cuda_unavailable",
        )
    if "insufficient" in text or (
        "driver" in text
        and any(marker in text for marker in ("old", "minimum", "version", "update", "cuda", "unsupported"))
    ):
        return (
            "cuda_driver_too_old",
            "NVIDIA driver is too old for CUDA; running on CPU.",
            "nvidia_driver_old",
        )
    if _is_cuda_dll_error(exc):
        return (
            "cuda_dll_missing",
            "CUDA runtime DLLs are missing; running on CPU.",
            "cuda_dll_missing",
        )
    return (
        "cuda_init_failed",
        "CUDA initialization failed; running on CPU.",
        "cuda_unavailable",
    )


def _cpu_fallback_compute_type(compute_type: str) -> str:
    """Pick a CPU-compatible compute type when falling back from CUDA."""
    return compute_type if compute_type in _CPU_SAFE_COMPUTE_TYPES else "auto"


def _unload_whisper_model(model: object) -> None:
    """Release native CTranslate2 resources if present."""
    ctranslate2_model = getattr(model, "model", None)
    unload_model = getattr(ctranslate2_model, "unload_model", None)
    if callable(unload_model):
        try:
            unload_model()
        except Exception:
            # Dropping the wrapper still releases its native references.
            logger.warning("CTranslate2 model unload failed during shutdown")


def _construct_whisper_model(
    model_source: str,
    *,
    device: str,
    compute_type: str,
    local_files_only: bool = False,
) -> WhisperModel:
    if local_files_only:
        return WhisperModel(
            model_source,
            device=device,
            compute_type=compute_type,
            local_files_only=True,
        )
    return WhisperModel(
        model_source,
        device=device,
        compute_type=compute_type,
    )


def _load_whisper_model_with_timeout(
    model_source: str,
    *,
    device: str,
    compute_type: str,
    local_files_only: bool,
    timeout_s: float,
) -> WhisperModel:
    """Bound native CUDA model initialization so a hung driver cannot block startup."""
    done = threading.Event()
    state_lock = threading.Lock()
    result_model: WhisperModel | None = None
    result_exc: BaseException | None = None
    timed_out = False

    def worker() -> None:
        nonlocal result_model, result_exc
        try:
            loaded = _construct_whisper_model(
                model_source,
                device=device,
                compute_type=compute_type,
                local_files_only=local_files_only,
            )
        except BaseException as exc:
            with state_lock:
                if not timed_out:
                    result_exc = exc
            done.set()
            return

        late = False
        with state_lock:
            if timed_out:
                late = True
            else:
                result_model = loaded
        done.set()
        if late:
            _unload_whisper_model(loaded)

    thread = threading.Thread(target=worker, name="whisper-cuda-load", daemon=True)
    thread.start()
    done.wait(timeout=timeout_s)

    with state_lock:
        if result_model is not None:
            return result_model
        if result_exc is not None:
            raise result_exc
        timed_out = True
    raise TimeoutError(f"CUDA model initialization exceeded {timeout_s:.1f}s")


def _resolve_repo_id(model: str) -> str | None:
    if os.path.exists(model):
        return None
    if "/" in model:
        return model
    if model in _PUBLIC_BUILTIN_MODELS:
        return _PUBLIC_BUILTIN_MODELS[model]
    return f"{_MODEL_REPO_PREFIX}{model}"


def _download_repo(repo_id: str) -> str:
    """Download a Whisper repository with deterministic Windows cache fallback.

    ``huggingface_hub`` otherwise sends a saved token implicitly. A stale token
    can make a public repository return 401, so Eve's fixed curated catalog uses
    explicit anonymous access. Its symlink-capability probe is process-global;
    serializing this small snapshot prevents a Windows privilege race from
    attempting a symlink after fallback was selected. Advanced/custom
    identifiers retain the library's existing authentication behavior.
    """
    kwargs: dict[str, object] = {
        "allow_patterns": list(_WHISPER_MODEL_ALLOW_PATTERNS),
        "max_workers": 1,
    }
    if repo_id in _PUBLIC_BUILTIN_MODELS.values():
        kwargs["token"] = False
    return snapshot_download(repo_id, **kwargs)


def _get_cuda_active(device: str, model: object) -> bool:
    """Report the device selected by the successfully created CT2 model.

    A device-count probe is not evidence that a model loaded on CUDA. This
    checks the underlying CTranslate2 model after construction instead.
    """
    if device == "cpu":
        return False
    ctranslate2_model = getattr(model, "model", None)
    active_device = getattr(ctranslate2_model, "device", None)
    return isinstance(active_device, str) and active_device.casefold().startswith("cuda")


def _get_vram_used_gb() -> float | None:
    try:
        completed = subprocess.run(
            [
                "nvidia-smi",
                "--query-gpu=memory.used",
                "--format=csv,noheader,nounits",
            ],
            check=True,
            capture_output=True,
            text=True,
            timeout=_NVIDIA_SMI_TIMEOUT_S,
        )
    except (
        FileNotFoundError,
        subprocess.CalledProcessError,
        subprocess.TimeoutExpired,
    ):
        return None
    first = completed.stdout.strip().splitlines()[0] if completed.stdout.strip() else ""
    try:
        return round(float(first.strip()) / 1024.0, 3)
    except ValueError:
        return None


def _build_options(settings: Settings) -> WhisperTranscribeOptions:
    vad_parameters: dict[str, int | float] = {
        "min_silence_duration_ms": settings.whisper_vad_min_silence_duration_ms,
        "speech_pad_ms": settings.whisper_vad_speech_pad_ms,
        "threshold": settings.whisper_vad_threshold,
    }
    language = settings.whisper_language.strip() if settings.whisper_language else None
    return WhisperTranscribeOptions(
        language=language or None,
        beam_size=settings.whisper_beam_size,
        temperature=settings.whisper_temperature,
        condition_on_previous_text=settings.whisper_condition_on_previous_text,
        without_timestamps=settings.whisper_without_timestamps,
        vad_filter=settings.whisper_vad_filter,
        vad_parameters=vad_parameters,
    )


# Approximate on-disk sizes for advanced built-in names that are intentionally
# outside the curated presentation catalog.
_MODEL_SIZES: dict[str, float] = {
    **{str(item.model): item.size_gb for item in FASTER_WHISPER_CATALOG},
    "large-v2": 2.9,
    "base": 0.1,
}


class WhisperEngine:
    def __init__(self, settings: Settings) -> None:
        model = settings.whisper_model
        device = settings.whisper_device
        compute_type = settings.whisper_compute_type
        model_size_gb = _MODEL_SIZES.get(model, 1.5)
        repo_id = _resolve_repo_id(model)
        cache_status = get_repo_cache_status(repo_id) if repo_id else None
        preflight_cached: bool | None = None
        model_source = model

        if repo_id:
            assert cache_status is not None
            preflight_cached = cache_status.status == "ready"
            if preflight_cached:
                model_source = cache_status.snapshot_path or model
                update_model_download_state(
                    model=model,
                    size_gb=model_size_gb,
                    status="ready",
                    cached=True,
                    detail="cached; loading model",
                    repo_id=repo_id,
                    path=cache_status.snapshot_path,
                    phase="loading",
                    progress_percent=100.0,
                )
            else:
                try:
                    check_download_disk_space(repo_id, model_size_gb)
                except DownloadDiskPreflightError as exc:
                    update_model_download_state(
                        model=model, size_gb=model_size_gb, status="error", cached=False,
                        detail=str(exc), repo_id=repo_id, path=cache_status.snapshot_path or cache_status.repo_path,
                        missing_files=cache_status.missing_files, partial_files=cache_status.partial_files, phase="error",
                    )
                    raise
                begin_model_download_progress(
                    model=model,
                    repo_id=repo_id,
                    size_gb=model_size_gb,
                    initial_bytes=get_cached_required_bytes(repo_id),
                )
                update_model_download_state(
                    model=model,
                    size_gb=model_size_gb,
                    status="downloading",
                    cached=False,
                    detail=f"download started ({cache_status.detail})",
                    repo_id=repo_id,
                    path=cache_status.snapshot_path or cache_status.repo_path,
                    missing_files=cache_status.missing_files,
                    partial_files=cache_status.partial_files,
                    phase="downloading",
                    progress_percent=None,
                )
                logger.info(
                    "Whisper model cache status is %s; loading may download (~%.1f GB).",
                    cache_status.status,
                    model_size_gb,
                )
        else:
            update_model_download_state(
                model=model,
                size_gb=model_size_gb,
                status="ready",
                cached=True,
                detail="local model; loading",
                path=model,
                phase="loading",
                progress_percent=100.0,
            )

        logger.info(
            "Loading Whisper model: %s (device=%s, compute_type=%s)",
            model, device, compute_type,
        )
        load_start = time.perf_counter()
        local_files_only = False
        if repo_id and preflight_cached is False:
            try:
                with track_huggingface_download_progress():
                    model_source = _download_repo(repo_id)
                mark_model_loading()
            except Exception as exc:
                if _is_network_error(exc):
                    logger.warning(
                        "Network/TLS error downloading model, retrying with local cache: %s",
                        exc,
                    )
                    mark_model_loading()
                    model_source = model
                    local_files_only = True
                else:
                    update_model_download_state(
                        model=model,
                        size_gb=model_size_gb,
                        status="error",
                        cached=preflight_cached,
                        detail="download failed",
                        repo_id=repo_id,
                        phase="error",
                    )
                    raise

        def _load_on_device(
            target_source: str,
            target_device: str,
            target_compute_type: str,
            *,
            use_local_only: bool,
        ) -> WhisperModel:
            try:
                if target_device == "cpu":
                    return _construct_whisper_model(
                        target_source,
                        device="cpu",
                        compute_type=target_compute_type,
                        local_files_only=use_local_only,
                    )
                return _load_whisper_model_with_timeout(
                    target_source,
                    device=target_device,
                    compute_type=target_compute_type,
                    local_files_only=use_local_only,
                    timeout_s=_CUDA_LOAD_TIMEOUT_S,
                )
            except Exception as exc:
                if not use_local_only and _is_network_error(exc):
                    logger.warning(
                        "Network/TLS error loading model, retrying with local cache: %s",
                        exc,
                    )
                    mark_model_loading()
                    if target_device == "cpu":
                        return _construct_whisper_model(
                            model,
                            device="cpu",
                            compute_type=target_compute_type,
                            local_files_only=True,
                        )
                    return _load_whisper_model_with_timeout(
                        model,
                        device=target_device,
                        compute_type=target_compute_type,
                        local_files_only=True,
                        timeout_s=_CUDA_LOAD_TIMEOUT_S,
                    )
                raise

        effective_device = device
        effective_compute_type = compute_type
        fallback_code: str | None = None
        fallback_reason: str | None = None
        fallback_warning_code: str | None = None

        try:
            self._model = _load_on_device(
                model_source,
                device,
                compute_type,
                use_local_only=local_files_only,
            )
        except Exception as exc:
            if _is_network_error(exc):
                update_model_download_state(
                    model=model,
                    size_gb=model_size_gb,
                    status="error",
                    cached=False,
                    detail="download failed: network error",
                    repo_id=repo_id,
                    phase="error",
                )
                raise
            if device != "cpu":
                fallback_code, fallback_reason, fallback_warning_code = _classify_cuda_load_failure(exc)
                logger.warning(
                    "CUDA Whisper model load failed (%s); falling back to CPU: %s",
                    fallback_code,
                    fallback_reason,
                    exc_info=None if isinstance(exc, TimeoutError) else exc,
                )
                effective_device = "cpu"
                effective_compute_type = _cpu_fallback_compute_type(compute_type)
                try:
                    self._model = _load_on_device(
                        model_source,
                        "cpu",
                        effective_compute_type,
                        use_local_only=local_files_only,
                    )
                except Exception as cpu_exc:
                    detail = (
                        "download failed: network error"
                        if _is_network_error(cpu_exc)
                        else "model loading failed"
                    )
                    update_model_download_state(
                        model=model,
                        size_gb=model_size_gb,
                        status="error",
                        cached=False if _is_network_error(cpu_exc) else preflight_cached,
                        detail=detail,
                        repo_id=repo_id,
                        phase="error",
                    )
                    raise
            else:
                update_model_download_state(
                    model=model,
                    size_gb=model_size_gb,
                    status="error",
                    cached=preflight_cached,
                    detail="model loading failed",
                    repo_id=repo_id,
                    phase="error",
                )
                raise

        self._load_time_s = time.perf_counter() - load_start
        self._model_name = model
        self._repo_id = repo_id
        self._model_path = (
            get_repo_cache_status(repo_id).snapshot_path if repo_id else model
        )
        self._cuda_active = _get_cuda_active(effective_device, self._model)
        if effective_device != "cpu" and not self._cuda_active:
            if effective_device == "cuda" and fallback_code is None:
                fallback_code = "cuda_init_failed"
                fallback_reason = "CUDA was unavailable; running on CPU."
                fallback_warning_code = "cuda_unavailable"
            effective_device = "cpu"
        self._device = effective_device
        self._compute_type = effective_compute_type
        self._fallback_code = fallback_code
        self._fallback_reason = fallback_reason
        self._fallback_warning_code = fallback_warning_code
        self._options = _build_options(settings)
        self._last_transcription_latency_s: float | None = None
        if preflight_cached is False:
            detail = "downloaded"
        elif preflight_cached is True:
            detail = "cached"
        else:
            detail = "local model"
        if fallback_reason is not None:
            detail = f"{detail} (CPU fallback)"
        update_model_download_state(
            model=model,
            size_gb=model_size_gb,
            status="ready",
            cached=True,
            detail=detail,
            repo_id=repo_id,
            path=self._model_path,
            phase="ready",
            progress_percent=100.0,
        )
        if preflight_cached is False:
            logger.info("Whisper model download complete.")
        logger.info("Whisper model loaded successfully")

    @property
    def engine_info(self) -> EngineInfo:
        return EngineInfo(
            id="whisper",
            name="Faster-Whisper",
            model=self._model_name,
            supports_hotwords=True,
            languages=["en", "de", "fr", "es", "it", "ja", "zh", "nl", "ko", "pt"],
            model_size_gb=_MODEL_SIZES.get(self._model_name, 1.5),
            repo_id=self._repo_id,
            model_path=self._model_path,
            device=self._device,
            compute_type=self._compute_type,
            cuda_active=self._cuda_active,
            load_time_s=round(self._load_time_s, 3),
            last_transcription_latency_s=(
                round(self._last_transcription_latency_s, 3)
                if self._last_transcription_latency_s is not None else None
            ),
            vram_used_gb=_get_vram_used_gb() if self._cuda_active else None,
            fallback_code=self._fallback_code,
            fallback_reason=self._fallback_reason,
            fallback_warning_code=self._fallback_warning_code,
        )

    def create_session(self) -> "WhisperSession":
        return WhisperSession(
            self._model,
            self._options,
            lambda latency: setattr(self, "_last_transcription_latency_s", latency),
        )

    def shutdown(self) -> None:
        logger.info("Shutting down Whisper engine")
        _unload_whisper_model(self._model)
        del self._model


class WhisperSession:
    def __init__(
        self,
        model: WhisperModel,
        options: WhisperTranscribeOptions,
        report_latency: Callable[[float], None],
    ) -> None:
        self._model = model
        self._options = options
        self._report_latency = report_latency
        self._last_result = TranscribeResult(text="", confidence=0.0, last_speech_end=None)

    def transcribe(
        self,
        audio: NDArray[np.float32],
        *,
        hotwords: str | None = None,
        options: TranscribeOptions | None = None,
    ) -> TranscribeResult:
        start = time.perf_counter()
        options = options or TranscribeOptions()
        condition_on_previous_text = resolve_option(
            self._options.condition_on_previous_text, options.condition_on_previous_text
        )
        without_timestamps = resolve_option(
            self._options.without_timestamps, options.without_timestamps
        )
        vad_filter = resolve_option(self._options.vad_filter, options.vad_filter)
        temperature = resolve_option(self._options.temperature, options.temperature)
        beam_size = resolve_option(self._options.beam_size, options.beam_size)
        text_parts: list[str] = []
        timed_segments: list[TranscribeSegment] = []
        total_prob = 0.0
        segment_count = 0
        last_speech_end: float | None = None

        failure: Exception | None = None
        try:
            segments, _info = self._model.transcribe(
                audio,
                language=self._options.language,
                hotwords=hotwords,
                beam_size=beam_size,
                temperature=temperature,
                condition_on_previous_text=condition_on_previous_text,
                without_timestamps=without_timestamps,
                word_timestamps=options.word_timestamps,
                vad_filter=vad_filter,
                vad_parameters=self._options.vad_parameters,
            )
            # Native inference runs during iteration, not just transcribe().
            for segment in segments:
                text_parts.append(segment.text.strip())
                total_prob += segment.avg_logprob
                segment_count += 1
                last_speech_end = segment.end
                if options.mode == "long_chunk" and hasattr(segment, "start"):
                    words = tuple(
                        TranscribeWord(word.word, word.start, word.end)
                        for word in getattr(segment, "words", None) or ()
                    )
                    timed_segments.append(
                        TranscribeSegment(segment.text.strip(), segment.start, segment.end, words)
                    )
        except Exception as exc:
            failure = exc
        self._report_latency(time.perf_counter() - start)

        text = " ".join(text_parts).strip()
        avg_confidence = 0.0
        if segment_count > 0:
            avg_log_prob = total_prob / segment_count
            avg_confidence = min(1.0, max(0.0, 1.0 + avg_log_prob / 2.0))

        self._last_result = TranscribeResult(
            text=text, confidence=avg_confidence, last_speech_end=last_speech_end,
            segments=tuple(timed_segments),
        )
        if failure is not None:
            message = str(failure).lower()
            if "cuda" in message and ("out of memory" in message or "cuda_error_out_of_memory" in message):
                raise VramExhaustedError(last_result=self._last_result) from failure
            raise IncompleteTranscriptionError(
                "Native transcription failed; available text is incomplete.",
                last_result=self._last_result,
            ) from failure
        return self._last_result

    def finalize(self) -> TranscribeResult:
        return self._last_result

    def close(self) -> None:
        pass
