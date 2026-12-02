"""Tests for adaptive long dictation final transcription."""

from __future__ import annotations

import tracemalloc
from types import SimpleNamespace

import numpy as np
import pytest

from audio.buffer import AudioBuffer
from audio.speech_activity import SpeechActivity
from session.context import SessionContext
import transcription.processor as processor_module
from transcription.errors import VramExhaustedError
from transcription.long_dictation import AudioChunk, plan_chunks, stitch_text, text_for_chunk
from transcription.types import TranscribeOptions, TranscribeResult, TranscribeSegment, TranscribeWord


def _settings(**overrides: object) -> SimpleNamespace:
    defaults = {
        "min_audio_for_transcription": 0.1,
        "allow_overlapping_inference": False,
        "transcription_max_workers": 1,
        "long_dictation_threshold_s": 30.0,
        "long_dictation_chunk_s": 25.0,
        "long_dictation_overlap_s": 0.75,
        # These tests pin the legacy whole-buffer path; see test_incremental_commit.py.
        "incremental_commit": False,
    }
    defaults.update(overrides)
    return SimpleNamespace(**defaults)


def _make_audio_buffer(audio: np.ndarray) -> AudioBuffer:
    buf = AudioBuffer()
    int16_samples = (audio * 32768.0).astype(np.int16)
    buf.append(0, int16_samples)
    return buf


class _RecordingSession:
    def __init__(self) -> None:
        self.calls: list[tuple[int, TranscribeOptions | None]] = []
        self.audio_inputs: list[np.ndarray] = []

    def transcribe(
        self,
        audio: np.ndarray,
        *,
        hotwords: str | None = None,
        options: TranscribeOptions | None = None,
    ) -> TranscribeResult:
        self.calls.append((len(audio), options))
        self.audio_inputs.append(np.array(audio, copy=True))
        return TranscribeResult(
            text=f"chunk {len(self.calls)}",
            confidence=0.8,
            last_speech_end=len(audio) / 16000,
        )

    def close(self) -> None:
        return


class _NonRetainingSession:
    def __init__(self) -> None:
        self.call_count = 0

    def transcribe(
        self,
        audio: np.ndarray,
        *,
        hotwords: str | None = None,
        options: TranscribeOptions | None = None,
    ) -> TranscribeResult:
        self.call_count += 1
        return TranscribeResult(
            text=f"chunk {self.call_count}",
            confidence=0.9,
            last_speech_end=None,
        )

    def close(self) -> None:
        return


class _RecordingRuntime:
    def __init__(self, session: _RecordingSession | _NonRetainingSession) -> None:
        self._session = session

    def open_session(self, _session_id: str) -> SimpleNamespace:
        return SimpleNamespace(session=self._session, close=lambda: None)


class _LowConfidenceFirstSession(_RecordingSession):
    def transcribe(
        self,
        audio: np.ndarray,
        *,
        hotwords: str | None = None,
        options: TranscribeOptions | None = None,
    ) -> TranscribeResult:
        self.calls.append((len(audio), options))
        if len(self.calls) == 1:
            return TranscribeResult(text="uncertain words", confidence=0.2, last_speech_end=1.0)
        return TranscribeResult(text="better words", confidence=0.8, last_speech_end=1.0)


class _RetryOomSession(_RecordingSession):
    def transcribe(
        self,
        audio: np.ndarray,
        *,
        hotwords: str | None = None,
        options: TranscribeOptions | None = None,
    ) -> TranscribeResult:
        self.calls.append((len(audio), options))
        if len(self.calls) == 1:
            return TranscribeResult(text="uncertain words", confidence=0.2, last_speech_end=1.0)
        if len(self.calls) == 2:
            raise VramExhaustedError(last_result=None)
        return TranscribeResult(text="recovered words", confidence=0.8, last_speech_end=1.0)


class _OverlappingOomSession(_RecordingSession):
    def transcribe(
        self,
        audio: np.ndarray,
        *,
        hotwords: str | None = None,
        options: TranscribeOptions | None = None,
    ) -> TranscribeResult:
        self.calls.append((len(audio), options))
        if len(self.calls) == 2:
            raise VramExhaustedError(
                last_result=TranscribeResult(
                    text="first chunk repeated", confidence=0.9, last_speech_end=24.0
                )
            )
        speech_end = 24.0 if len(self.calls) == 1 else 0.1
        return TranscribeResult(
            text=f"chunk {len(self.calls)}", confidence=0.8, last_speech_end=speech_end
        )


def test_plan_chunks_uses_overlap_after_first_chunk() -> None:
    audio = np.zeros(int(62.8 * 16000), dtype=np.float32)

    chunks = plan_chunks(audio, chunk_s=25.0, overlap_s=0.75)

    assert len(chunks) == 3
    assert chunks[0].start_s == pytest.approx(0.0)
    assert chunks[1].start_s == pytest.approx(chunks[0].end_s - 0.75)
    assert chunks[2].start_s == pytest.approx(chunks[1].end_s - 0.75)
    assert chunks[-1].end_s == pytest.approx(62.8)


def test_stitch_text_preserves_repetition_without_timing_evidence() -> None:
    result = stitch_text(
        [
            "This is the first part of a sentence",
            "part of a sentence that continues cleanly",
            "continues cleanly into the end.",
        ]
    )
    assert result == (
        "This is the first part of a sentence part of a sentence that continues cleanly "
        "continues cleanly into the end."
    )
    assert stitch_text(["and that was that.", "That was incredible."]) == (
        "and that was that. That was incredible."
    )


@pytest.mark.parametrize("previous_has_word_timings", [False, True])
def test_segment_dedup_requires_matching_text_and_audio_time(previous_has_word_timings) -> None:
    previous_chunk = AudioChunk(1, 2, 0, 400000, 0, 400000)
    current_chunk = AudioChunk(2, 2, 388000, 800000, 400000, 800000)
    words = (TranscribeWord(" That.", 24.3, 24.9),) if previous_has_word_timings else ()
    old = TranscribeResult("That.", 0.9, 24.9, (TranscribeSegment("That.", 24.3, 24.9, words),))
    current = TranscribeResult("That. That was incredible.", 0.9, 2.0, (
        TranscribeSegment("That.", 0.05, 0.65),  # Same speech at absolute 24.30..24.90.
        TranscribeSegment("That was incredible.", 0.8, 2.0),  # New speech after 25.0.
    ))
    assert text_for_chunk(current, current_chunk, (previous_chunk, old)) == "That was incredible."
    # Equal text at a different time is intentional repetition, not overlap.
    earlier = TranscribeResult("That.", 0.9, 20.0, (TranscribeSegment("That.", 19.0, 20.0),))
    assert text_for_chunk(current, current_chunk, (previous_chunk, earlier)) == current.text
    # Audio previously processed without recognizing this segment isn't proof.
    assert text_for_chunk(current, current_chunk, (previous_chunk, TranscribeResult("", 0.0, None))) == current.text
    # Ambiguous crossing segments are kept in full; word equality cannot delete them.
    crossing = TranscribeResult("That was that.", 0.9, 1.1, (TranscribeSegment("That was that.", 0.1, 1.1),))
    assert text_for_chunk(crossing, current_chunk, (previous_chunk, old)) == crossing.text


@pytest.mark.parametrize("first_has_word_timings", [False, True])
def test_segment_fallback_and_word_matching_share_prior_occurrences(first_has_word_timings) -> None:
    previous = AudioChunk(1, 2, 0, 400000, 0, 400000)
    current = AudioChunk(2, 2, 388000, 800000, 400000, 800000)
    old = TranscribeResult("very", 0.9, 24.75, (
        TranscribeSegment("very", 24.25, 24.75, (TranscribeWord(" very", 24.25, 24.75),)),
    ))
    first_words = (TranscribeWord(" very", 0.0, 0.25),) if first_has_word_timings else ()
    second_words = () if first_has_word_timings else (TranscribeWord(" very", 0.25, 0.5),)
    result = TranscribeResult("very very useful", 0.9, 1.25, (
        TranscribeSegment("very", 0.0, 0.25, first_words),
        TranscribeSegment("very", 0.25, 0.5, second_words),
        TranscribeSegment("useful", 0.8, 1.25),
    ))
    assert text_for_chunk(result, current, (previous, old)) == "very useful"


@pytest.mark.parametrize("previous_count", [1, 2])
@pytest.mark.parametrize("split_current", [False, True])
def test_overlapping_words_use_each_prior_occurrence_once(previous_count, split_current) -> None:
    previous = AudioChunk(1, 2, 0, 400000, 0, 400000)
    current = AudioChunk(2, 2, 388000, 800000, 400000, 800000)
    previous_words = (
        (TranscribeWord(" very", 24.25, 24.75),)
        if previous_count == 1
        else (TranscribeWord(" very", 24.25, 24.5), TranscribeWord(" very", 24.5, 24.75))
    )
    old_text = " ".join(["very"] * previous_count)
    old_segment = TranscribeSegment(old_text, 24.25, 24.75, previous_words)
    words = (
        TranscribeWord(" very", 0.0, 0.25),
        TranscribeWord(" very", 0.25, 0.5),
        TranscribeWord(" useful", 0.8, 1.25),
    )
    segments = (
        (TranscribeSegment("very", 0.0, 0.25, words[:1]),
         TranscribeSegment("very useful", 0.25, 1.25, words[1:]))
        if split_current
        else (TranscribeSegment("very very useful", 0.0, 1.25, words),)
    )
    result = text_for_chunk(
        TranscribeResult("very very useful", 0.9, 1.25, segments),
        current,
        (previous, TranscribeResult(old_text, 0.9, 24.75, (old_segment,))),
    )
    assert result == ("very useful" if previous_count == 1 else "useful")


@pytest.mark.asyncio
async def test_final_uses_single_pass_below_threshold(monkeypatch: pytest.MonkeyPatch) -> None:
    session = _RecordingSession()
    runtime = _RecordingRuntime(session)
    audio = np.zeros(int(10 * 16000), dtype=np.float32)
    buf = _make_audio_buffer(audio)
    context = SimpleNamespace(
        session_id="short",
        audio_buffer=buf,
        hotwords=None,
        speech_activity=SpeechActivity(),
    )

    monkeypatch.setattr(processor_module, "get_settings", lambda: _settings())
    monkeypatch.setattr(processor_module, "get_model_runtime", lambda: runtime)

    processor = processor_module.TranscriptionProcessor(context)
    result = await processor.transcribe_final()

    assert result.text == "chunk 1"
    assert len(session.calls) == 1
    assert session.calls[0][0] == len(audio)
    assert session.calls[0][1] is None
    buf.close()


@pytest.mark.asyncio
async def test_lab_does_not_decode_timing_only_partials_after_long_threshold(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    session = _RecordingSession()
    runtime = _RecordingRuntime(session)
    audio_buffer = AudioBuffer()
    audio_buffer.append(0, np.ones(4 * 16000, dtype=np.int16))
    context = SessionContext(
        session_id="long-partial",
        audio_buffer=audio_buffer,
        speculative_partials=True,
    )

    monkeypatch.setattr(
        processor_module,
        "get_settings",
        lambda: _settings(long_dictation_threshold_s=3.0, incremental_commit=False),
    )
    monkeypatch.setattr(processor_module, "get_model_runtime", lambda: runtime)

    processor = processor_module.TranscriptionProcessor(context)
    result = await processor.transcribe_partial()

    assert result is None
    assert session.calls == []
    processor.close()
    audio_buffer.close()


@pytest.mark.asyncio
async def test_final_uses_chunked_long_path_and_reports_progress(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    session = _RecordingSession()
    runtime = _RecordingRuntime(session)
    audio = np.zeros(int(62.8 * 16000), dtype=np.float32)
    buf = _make_audio_buffer(audio)
    context = SimpleNamespace(
        session_id="long",
        audio_buffer=buf,
        hotwords=None,
    )
    progress: list[tuple[int, int]] = []

    async def _progress(index: int, total: int) -> None:
        progress.append((index, total))

    monkeypatch.setattr(processor_module, "get_settings", lambda: _settings())
    monkeypatch.setattr(processor_module, "get_model_runtime", lambda: runtime)

    processor = processor_module.TranscriptionProcessor(context)
    result = await processor.transcribe_final(progress_callback=_progress)

    assert result.text == "chunk 1 chunk 2 chunk 3"
    assert len(session.calls) == 3
    assert progress == [(1, 3), (2, 3), (3, 3)]
    assert all(call[1] is not None for call in session.calls)
    assert all(call[1].condition_on_previous_text is False for call in session.calls if call[1])
    buf.close()


async def test_processor_deduplicates_timed_audio_overlap_and_keeps_new_repetition(monkeypatch):
    class Session:
        calls = 0

        def transcribe(self, audio, **kwargs):
            self.calls += 1
            if self.calls == 1:
                return TranscribeResult("That.", 0.9, 24.9, (TranscribeSegment("That.", 24.3, 24.9),))
            return TranscribeResult("That. That was incredible.", 0.9, 2.0, (
                TranscribeSegment("That.", 0.05, 0.65),
                TranscribeSegment("That was incredible.", 0.8, 2.0),
            ))

    monkeypatch.setattr(processor_module, "get_settings", lambda: _settings())
    monkeypatch.setattr(processor_module, "get_model_runtime", lambda: _RecordingRuntime(Session()))
    buf = _make_audio_buffer(np.zeros(31 * 16000, dtype=np.float32))
    processor = processor_module.TranscriptionProcessor(SimpleNamespace(session_id="timed", audio_buffer=buf, hotwords=None))
    try:
        result = await processor.transcribe_final()
        assert result.text == "That. That was incredible."
    finally:
        processor.close()
        buf.close()


@pytest.mark.asyncio
async def test_long_final_retains_completed_work_and_marks_oom_incomplete(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    session = _OverlappingOomSession()
    runtime = _RecordingRuntime(session)
    audio = np.zeros(int(62.8 * 16000), dtype=np.float32)
    buf = _make_audio_buffer(audio)
    context = SimpleNamespace(session_id="oom", audio_buffer=buf, hotwords=None)

    monkeypatch.setattr(processor_module, "get_settings", lambda: _settings())
    monkeypatch.setattr(processor_module, "get_model_runtime", lambda: runtime)

    with pytest.raises(VramExhaustedError) as failure:
        await processor_module.TranscriptionProcessor(context).transcribe_final()

    assert failure.value.last_result.text == "chunk 1 first chunk repeated"
    assert failure.value.last_result.last_speech_end == pytest.approx(48.25)
    assert len(session.calls) == 2  # Bounded recovery stops at the failed chunk.
    buf.close()


@pytest.mark.asyncio
async def test_low_confidence_long_chunk_retries_with_safer_options(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    session = _LowConfidenceFirstSession()
    runtime = _RecordingRuntime(session)
    audio = np.zeros(int(31 * 16000), dtype=np.float32)
    buf = _make_audio_buffer(audio)
    context = SimpleNamespace(
        session_id="retry",
        audio_buffer=buf,
        hotwords=None,
    )

    monkeypatch.setattr(
        processor_module,
        "get_settings",
        lambda: _settings(long_dictation_chunk_s=30.0),
    )
    monkeypatch.setattr(processor_module, "get_model_runtime", lambda: runtime)

    processor = processor_module.TranscriptionProcessor(context)
    result = await processor.transcribe_final()

    assert result.text == "better words better words"
    assert len(session.calls) == 3
    assert session.calls[1][1] is not None
    assert session.calls[1][1].beam_size == 3
    buf.close()


@pytest.mark.asyncio
async def test_low_confidence_retry_oom_keeps_first_chunk_result(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    session = _RetryOomSession()
    runtime = _RecordingRuntime(session)
    audio = np.zeros(int(31 * 16000), dtype=np.float32)
    buf = _make_audio_buffer(audio)
    context = SimpleNamespace(
        session_id="retry-oom",
        audio_buffer=buf,
        hotwords=None,
    )

    monkeypatch.setattr(
        processor_module,
        "get_settings",
        lambda: _settings(long_dictation_chunk_s=30.0),
    )
    monkeypatch.setattr(processor_module, "get_model_runtime", lambda: runtime)

    processor = processor_module.TranscriptionProcessor(context)
    result = await processor.transcribe_final()

    assert result.text == "uncertain words recovered words"
    assert len(session.calls) == 3
    buf.close()


@pytest.mark.asyncio
async def test_long_final_never_materializes_full_audio_buffer(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    session = _RecordingSession()
    runtime = _RecordingRuntime(session)
    audio = np.zeros(int(62.8 * 16000), dtype=np.float32)
    buf = _make_audio_buffer(audio)

    def _fail_full_conversion() -> np.ndarray:
        raise AssertionError("long final must not convert the full audio buffer")

    monkeypatch.setattr(buf, "get_audio_float32", _fail_full_conversion)
    context = SimpleNamespace(
        session_id="long-no-full-conv",
        audio_buffer=buf,
        hotwords=None,
    )

    monkeypatch.setattr(processor_module, "get_settings", lambda: _settings())
    monkeypatch.setattr(processor_module, "get_model_runtime", lambda: runtime)

    processor = processor_module.TranscriptionProcessor(context)
    result = await processor.transcribe_final()
    assert result.text == "chunk 1 chunk 2 chunk 3"
    buf.close()


def test_plan_chunks_with_spooled_audio_buffer_matches_ndarray() -> None:
    duration_s = 60.0
    total_samples = int(duration_s * 16000)
    ramp_int16 = (np.arange(total_samples, dtype=np.int32) % 1000 - 500).astype(np.int16)
    expected_f32 = ramp_int16.astype(np.float32) / 32768.0

    buffer = AudioBuffer(_max_resident_bytes=1024)
    buffer.append(0, ramp_int16)

    chunks_nd = plan_chunks(expected_f32, chunk_s=25.0, overlap_s=0.75)
    chunks_buf = plan_chunks(buffer, chunk_s=25.0, overlap_s=0.75)

    assert len(chunks_nd) == len(chunks_buf)
    for c_nd, c_buf in zip(chunks_nd, chunks_buf):
        assert c_nd.index == c_buf.index
        assert c_nd.total == c_buf.total
        assert c_nd.start_sample == c_buf.start_sample
        assert c_nd.end_sample == c_buf.end_sample
        assert c_nd.logical_start_sample == c_buf.logical_start_sample
        assert c_nd.logical_end_sample == c_buf.logical_end_sample

    buffer.close()


@pytest.mark.asyncio
async def test_two_hour_final_resident_memory_bounded(monkeypatch: pytest.MonkeyPatch) -> None:
    """Actual accelerated 2-hour audio ingestion + non-retaining chunked final verification."""
    session = _NonRetainingSession()
    runtime = _RecordingRuntime(session)

    # Ingest actual 2 hours of synthetic PCM audio (7,200s = 115,200,000 samples)
    buffer = AudioBuffer()
    chunk = np.ones(3200, dtype=np.int16)
    for i in range(36000):
        buffer.append(i, chunk)

    assert buffer.sample_count == 7200 * 16000
    assert buffer.duration_seconds == 7200.0
    assert buffer._file is not None
    assert buffer._file._rolled is True

    context = SimpleNamespace(
        session_id="two-hour-sim",
        audio_buffer=buffer,
        hotwords=None,
    )

    monkeypatch.setattr(processor_module, "get_settings", lambda: _settings(long_dictation_threshold_s=30.0))
    monkeypatch.setattr(processor_module, "get_model_runtime", lambda: runtime)

    tracemalloc.start()
    try:
        processor = processor_module.TranscriptionProcessor(context)
        result = await processor.transcribe_final()
        current, peak = tracemalloc.get_traced_memory()
    finally:
        tracemalloc.stop()

    assert result.audio_duration == 7200.0
    # Verified: 7200s planned into chunks, transcribed chunk-by-chunk without full allocation
    assert session.call_count >= 200
    # Peak Python heap allocation during 2-hour chunked final is strictly bounded (< 15 MiB)
    assert peak < 15 * 1024 * 1024
    buffer.close()


@pytest.mark.asyncio
async def test_extreme_configuration_clamped_and_memory_bounded(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Extreme threshold and chunk settings are clamped to safe memory invariants."""
    session = _NonRetainingSession()
    runtime = _RecordingRuntime(session)

    # 150 seconds of audio (exceeds max advertised threshold 120s)
    buffer = AudioBuffer(_max_resident_bytes=1024)
    buffer.append(0, np.ones(150 * 16000, dtype=np.int16))

    # User configured extreme values attempting to bypass chunking or request huge chunk
    extreme_settings = _settings(
        long_dictation_threshold_s=8000.0,
        long_dictation_chunk_s=8000.0,
    )
    monkeypatch.setattr(processor_module, "get_settings", lambda: extreme_settings)
    monkeypatch.setattr(processor_module, "get_model_runtime", lambda: runtime)

    processor = processor_module.TranscriptionProcessor(
        context=SimpleNamespace(
            session_id="extreme-cfg",
            audio_buffer=buffer,
            hotwords=None,
        )
    )

    # Verify effective processor properties are safely clamped
    assert processor._long_dictation_threshold_s == 120.0
    assert processor._long_dictation_chunk_s == 60.0

    # Ensure get_audio_float32 (monolithic read) is NEVER called
    def _fail_monolithic() -> np.ndarray:
        raise AssertionError("Extreme config must not trigger monolithic full audio materialization")
    monkeypatch.setattr(buffer, "get_audio_float32", _fail_monolithic)

    result = await processor.transcribe_final()
    assert result.audio_duration == 150.0
    assert session.call_count >= 3
    buffer.close()
