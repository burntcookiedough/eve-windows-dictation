"""Faster-Whisper engine adapter."""

import logging
import os
import re
import subprocess
import time
from dataclasses import dataclass
from typing import Callable, Iterable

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
from transcription.errors import CudaLoadError, IncompleteTranscriptionError, VramExhaustedError, iter_exception_chain

logger = logging.getLogger(__name__)

_NETWORK_ERROR_MARKERS = ("TLS", "SSL", "certificate", "ConnectionError", "urlopen")
_CUDA_DLL_LOAD_ERROR = re.compile(
    r"^(?:library |(?:cannot|could not|failed to) load library )"
    r"['\"]?(?:lib)?(?:cublas|cudart|cufft|cudnn)[\w.-]*\.(?:dll|so(?:\.\d+)*)(?:['\"])?(?=\s|:|$)"
)
_CUDA_LOAD_ERROR_PREFIXES = (
    "cuda failed with error ",
    "cuda driver ",
    "cuda out of memory",
    "cublas failed with status ",
    "cudnn failed with status ",
    "this ctranslate2 package was not compiled with cuda support",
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
_SHORT_WINDOW_REPO_ID = "Systran/faster-whisper-small"
_SHORT_WINDOW_MIN_FRAMES = 1000
_SHORT_WINDOW_STEP_FRAMES = 200
_SHORT_WINDOW_PAD_FRAMES = 200
_SHORT_WINDOW_MAX_TARGET_FRAMES = 2600
_SHORT_WINDOW_MIN_EMPTY_FALLBACK_SAMPLES = 8000  # 0.5 s at 16 kHz


def _short_window_target_frames(content_frames: int) -> int | None:
    """Return a 10-26 s padded mel width for short CPU small decodes, else None."""
    if content_frames <= 0:
        return None
    needed = content_frames + _SHORT_WINDOW_PAD_FRAMES
    buckets = (needed + _SHORT_WINDOW_STEP_FRAMES - 1) // _SHORT_WINDOW_STEP_FRAMES
    target = max(_SHORT_WINDOW_MIN_FRAMES, buckets * _SHORT_WINDOW_STEP_FRAMES)
    if target > _SHORT_WINDOW_MAX_TARGET_FRAMES:
        return None
    return target


def _segment_exceeds_compression_ratio(
    segment: object,
    threshold: float,
    get_compression_ratio: Callable[[str], float],
) -> bool:
    ratio = getattr(segment, "compression_ratio", None)
    if ratio is None:
        text = getattr(segment, "text", "")
        if not text:
            return False
        ratio = get_compression_ratio(text)
    return float(ratio) > threshold


@dataclass(frozen=True)
class WhisperTranscribeOptions:
    language: str | None
    beam_size: int
    temperature: float
    condition_on_previous_text: bool
    without_timestamps: bool
    vad_filter: bool
    vad_parameters: dict[str, int | float]


def _is_network_error(exc: BaseException) -> bool:
    """Detect TLS/network errors that local-only loading can recover from."""
    for e in iter_exception_chain(exc):
        msg = str(e)
        if any(marker.lower() in msg.lower() for marker in _NETWORK_ERROR_MARKERS):
            return True
    return False


def _cuda_load_error(exc: Exception) -> CudaLoadError | None:
    # Match native diagnostic prefixes and library basenames. Model paths
    # embedded in file-open errors can contain any of these words.
    for cause in iter_exception_chain(exc):
        message = str(cause).lower()
        if message.startswith("cuda runtime dlls are missing") or _CUDA_DLL_LOAD_ERROR.match(message):
            return CudaLoadError(
                "CUDA runtime DLLs are missing. Install/update the NVIDIA driver or switch to CPU mode.",
                code="cuda_dll_missing",
            )
        if message.startswith(_CUDA_LOAD_ERROR_PREFIXES):
            return CudaLoadError("The selected model could not initialize the CUDA runtime.")
    return None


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

        def load_model(source: str, *, local_files_only: bool = False) -> WhisperModel:
            try:
                return WhisperModel(
                    source, device=device, compute_type=compute_type, local_files_only=local_files_only,
                )
            except Exception as exc:
                cuda_error = _cuda_load_error(exc) if device != "cpu" else None
                if cuda_error is None:
                    raise
                logger.error("CUDA runtime failed while loading Whisper.", exc_info=exc)
                update_model_download_state(
                    model=model,
                    size_gb=model_size_gb,
                    status="error",
                    cached=preflight_cached,
                    detail="model loading failed: CUDA runtime unavailable",
                    repo_id=repo_id,
                    phase="error",
                )
                raise cuda_error from exc

        load_start = time.perf_counter()
        try:
            if repo_id and preflight_cached is False:
                with track_huggingface_download_progress():
                    model_source = _download_repo(repo_id)
                mark_model_loading()
            self._model = load_model(model_source)
        except CudaLoadError:
            raise
        except Exception as exc:
            if _is_network_error(exc):
                logger.warning(
                    "Network/TLS error loading model, retrying with local cache: %s", exc,
                )
                try:
                    mark_model_loading()
                    self._model = load_model(model, local_files_only=True)
                except CudaLoadError:
                    raise
                except Exception as fallback_exc:
                    update_model_download_state(
                        model=model,
                        size_gb=model_size_gb,
                        status="error",
                        cached=False,
                        detail="download failed: network error",
                        repo_id=repo_id,
                        phase="error",
                    )
                    raise fallback_exc from exc
            else:
                update_model_download_state(
                    model=model,
                    size_gb=model_size_gb,
                    status="error",
                    cached=preflight_cached,
                    detail=(
                        "download failed"
                        if preflight_cached is False
                        else "model loading failed"
                    ),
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
        self._device = device
        self._compute_type = compute_type
        self._cuda_active = _get_cuda_active(device, self._model)
        self._options = _build_options(settings)
        self._last_transcription_latency_s: float | None = None
        if preflight_cached is False:
            detail = "downloaded"
        elif preflight_cached is True:
            detail = "cached"
        else:
            detail = "local model"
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
            vram_used_gb=_get_vram_used_gb(),
        )

    def create_session(self) -> "WhisperSession":
        short_cpu_window = (
            not self._cuda_active
            and self._repo_id == _SHORT_WINDOW_REPO_ID
        )
        return WhisperSession(
            self._model,
            self._options,
            lambda latency: setattr(self, "_last_transcription_latency_s", latency),
            short_cpu_window=short_cpu_window,
            fast_pause_predecode=self._cuda_active or short_cpu_window,
        )

    def shutdown(self) -> None:
        logger.info("Shutting down Whisper engine")
        model = self._model
        ctranslate2_model = getattr(model, "model", None)
        unload_model = getattr(ctranslate2_model, "unload_model", None)
        if callable(unload_model):
            try:
                unload_model()
            except Exception:
                # Dropping the wrapper still releases its native references.
                logger.warning("CTranslate2 model unload failed during shutdown")
        del self._model


class WhisperSession:
    def __init__(
        self,
        model: WhisperModel,
        options: WhisperTranscribeOptions,
        report_latency: Callable[[float], None],
        *,
        short_cpu_window: bool = False,
        fast_pause_predecode: bool = False,
    ) -> None:
        self._model = model
        self._options = options
        self._report_latency = report_latency
        self._short_cpu_window = short_cpu_window
        self._fast_pause_predecode = fast_pause_predecode
        self._last_result = TranscribeResult(text="", confidence=0.0, last_speech_end=None)

    @property
    def fast_pause_predecode(self) -> bool:
        """True when a single decode is fast enough to run on speech pauses."""
        return self._fast_pause_predecode

    def _try_short_cpu_window(
        self,
        audio: NDArray[np.float32],
        *,
        hotwords: str | None,
        beam_size: int,
        temperature: float,
        condition_on_previous_text: bool,
        without_timestamps: bool,
        word_timestamps: bool,
        vad_filter: bool,
    ) -> tuple[Iterable[object], float] | None:
        """Encode short fixed-language CPU small speech in min-padded 10-26 s mel windows."""
        if not self._short_cpu_window or word_timestamps:
            return None

        native_model = self._model.model
        is_multilingual = bool(native_model.is_multilingual)
        language = self._options.language
        if language is None:
            if is_multilingual:
                return None
            language = "en"
        elif not is_multilingual and language != "en":
            language = "en"

        # Relies on faster-whisper 1.2.1 internals (Tokenizer, TranscriptionOptions,
        # FeatureExtractor hop length, restore_speech_timestamps); re-run replay
        # benchmarks before bumping faster-whisper or ctranslate2.
        from faster_whisper.transcribe import (
            Tokenizer,
            TranscriptionOptions,
            get_compression_ratio,
            get_suppressed_tokens,
            restore_speech_timestamps,
        )
        from faster_whisper.vad import (
            VadOptions,
            collect_chunks,
            get_speech_timestamps,
        )

        speech_chunks = None
        processed_audio = audio
        if vad_filter:
            vad_options = VadOptions(**self._options.vad_parameters)
            speech_chunks = get_speech_timestamps(audio, vad_options)
            if not speech_chunks:
                return (), 0.0
            audio_chunks, _ = collect_chunks(audio, speech_chunks)
            processed_audio = np.concatenate(audio_chunks, axis=0)
        if len(processed_audio) == 0:
            return (), 0.0

        feature_extractor = self._model.feature_extractor
        sampling_rate = int(feature_extractor.sampling_rate)
        content_frames = len(processed_audio) // int(feature_extractor.hop_length)
        target_frames = _short_window_target_frames(content_frames)
        if target_frames is None:
            return None

        features = feature_extractor(processed_audio)
        pad_frames = target_frames - features.shape[-1]
        if pad_frames > 0:
            pad_value = float(features.min()) if features.size else 0.0
            padded = np.pad(
                features,
                ((0, 0), (0, pad_frames)),
                mode="constant",
                constant_values=pad_value,
            )
        else:
            padded = features[:, :target_frames]

        encoder_output = self._model.encode(padded)
        tokenizer = Tokenizer(
            self._model.hf_tokenizer,
            is_multilingual,
            task="transcribe",
            language=language,
        )
        tx_options = TranscriptionOptions(
            beam_size=beam_size,
            best_of=5,
            patience=1.0,
            length_penalty=1.0,
            repetition_penalty=1.0,
            no_repeat_ngram_size=0,
            log_prob_threshold=-1.0,
            no_speech_threshold=0.6,
            compression_ratio_threshold=2.4,
            condition_on_previous_text=condition_on_previous_text,
            prompt_reset_on_temperature=0.5,
            temperatures=[temperature],
            initial_prompt=None,
            prefix=None,
            suppress_blank=True,
            suppress_tokens=get_suppressed_tokens(tokenizer, [-1]),
            without_timestamps=without_timestamps,
            max_initial_timestamp=1.0,
            word_timestamps=False,
            prepend_punctuations="\"'“¿([{-",
            append_punctuations="\"'.。,，!！?？:：”)]}、",
            multilingual=False,
            max_new_tokens=None,
            clip_timestamps="0",
            hallucination_silence_threshold=None,
            hotwords=hotwords,
        )
        short_segments = list(
            self._model.generate_segments(
                features,
                tokenizer,
                tx_options,
                False,
                encoder_output=encoder_output,
            )
        )
        joined_text = " ".join(
            getattr(seg, "text", "").strip() for seg in short_segments
        ).strip()
        threshold = tx_options.compression_ratio_threshold
        if threshold is not None and (
            any(
                _segment_exceeds_compression_ratio(seg, threshold, get_compression_ratio)
                for seg in short_segments
            )
            or (joined_text and get_compression_ratio(joined_text) > threshold)
        ):
            logger.debug(
                "Short CPU window exceeded compression_ratio_threshold (%.2f); falling back to 30 s decode.",
                threshold,
            )
            return None
        if len(processed_audio) >= _SHORT_WINDOW_MIN_EMPTY_FALLBACK_SAMPLES and not joined_text:
            logger.debug(
                "Short CPU window returned empty text on %.2f s of speech; falling back to 30 s decode.",
                len(processed_audio) / sampling_rate,
            )
            return None
        max_audio_end = len(audio) / sampling_rate
        if speech_chunks:
            return (
                restore_speech_timestamps(short_segments, speech_chunks, sampling_rate),
                max_audio_end,
            )
        return short_segments, max_audio_end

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
            short_result = self._try_short_cpu_window(
                audio,
                hotwords=hotwords,
                beam_size=beam_size,
                temperature=temperature,
                condition_on_previous_text=condition_on_previous_text,
                without_timestamps=without_timestamps,
                word_timestamps=options.word_timestamps,
                vad_filter=vad_filter,
            )
            max_audio_end: float | None = None
            if short_result is not None:
                segments, max_audio_end = short_result
            else:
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
                seg_end = (
                    min(segment.end, max_audio_end)
                    if max_audio_end is not None and segment.end is not None
                    else segment.end
                )
                last_speech_end = seg_end
                if options.mode == "long_chunk" and hasattr(segment, "start"):
                    seg_start = (
                        min(segment.start, seg_end)
                        if seg_end is not None
                        else segment.start
                    )
                    words = tuple(
                        TranscribeWord(word.word, word.start, word.end)
                        for word in getattr(segment, "words", None) or ()
                    )
                    timed_segments.append(
                        TranscribeSegment(segment.text.strip(), seg_start, seg_end, words)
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
