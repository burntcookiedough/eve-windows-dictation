"""Incremental commit: seal recorded audio while the user is still talking.

Sealed audio is decoded once and its text becomes committed. The final
decodes only the uncommitted tail. The Lab can reuse a settled draft.
"""

from __future__ import annotations

from dataclasses import dataclass, field, replace

import numpy as np

from audio.buffer import AudioBuffer
from audio.speech_activity import SpeechActivity, WINDOW_SAMPLES
from protocol.constants import AUDIO_SAMPLE_RATE
from transcription.long_dictation import AudioChunk, find_quiet_boundary, stitch_text, text_for_chunk
from transcription.types import TranscribeResult

FRAME_SAMPLES = AUDIO_SAMPLE_RATE // 50  # 20 ms energy frames
# A pause must last this long before it may hold a seal; stop closures and
# inter-word gaps inside one phrase are much shorter.
MIN_SEAL_SILENCE_S = 0.4
# In #295, Silero measured a 400 ms join as short as 320 ms. Allow that
# observed 80 ms contraction for recovery (Silero uses 32 ms windows).
MIN_RECOVERY_SILENCE_S = 0.32
QUIET_NOISE_RATIO = 3.0
# Reusing a decode needs this much model-confirmed non-speech at its end.
SETTLED_GUARD_S = 0.3
# That stretch must be steady noise (p95 within 6 dB of its median), and new
# audio may be at most 6 dB above that median. A click, breath or soft speech
# in either fails the check, so the caller decodes again.
SETTLED_NOISE_RATIO = 2.0
SETTLED_ABS_FLOOR = 1e-4
# Never let one decode stand in for more than this much later audio: speech at
# room-noise level (a whisper) can pass the energy check, so bound what it hides.
SETTLED_MAX_NEW_S = 3.0
FORCE_SEAL_SEARCH_S = 1.5
# Whisper can end a decode at a sentence pause although speech follows (#289).
# At least this much speech after a real pause past the decode's end is
# decoded again.
MIN_UNCOVERED_SPEECH_S = 0.25
# Pause duration before starting a silent background pre-decode of the tail.
PREDECODE_SILENCE_S = 0.25
# Minimum speech span after committed_end before running a silent pre-decode.
PREDECODE_MIN_AUDIO_S = 0.5
# Skip the word-decay tail after Silero's pause onset when checking silence RMS.
PREDECODE_DECAY_GUARD_S = 0.08
# Minimum Silero silence inside a cached pre-decode to allow settled reuse.
PREDECODE_SETTLED_GUARD_S = 0.20
# Keep silent pause pre-decodes within the fast short-window ceiling; longer
# spans are handled by plan_seal.
PREDECODE_MAX_TAIL_S = 24.0


@dataclass(frozen=True, slots=True)
class Decode:
    """One completed decode and the absolute buffer range it covered."""

    chunk: AudioChunk
    result: TranscribeResult


@dataclass(slots=True)
class CommittedTranscript:
    """Text that is final while recording continues."""

    end_sample: int = 0
    overlap_samples: int = 0
    texts: list[str] = field(default_factory=list)
    previous: Decode | None = None
    weighted_confidence: float = 0.0
    total_weight: float = 0.0
    last_speech_end: float | None = None

    @property
    def text(self) -> str:
        return stitch_text(self.texts)

    def tail_chunk(self, total_samples: int) -> AudioChunk:
        """The uncommitted range, with overlap only after a forced seal."""
        start = max(0, self.end_sample - self.overlap_samples)
        return AudioChunk(1, 1, start, total_samples, self.end_sample, total_samples)

    def text_for(self, decode: Decode) -> str:
        previous = (self.previous.chunk, self.previous.result) if self.previous else None
        return text_for_chunk(decode.result, decode.chunk, previous)

    def append(self, decode: Decode) -> None:
        chunk, result = decode.chunk, decode.result
        self.texts.append(self.text_for(decode))
        weight = max(0.001, chunk.logical_duration_s)
        self.weighted_confidence += result.confidence * weight
        self.total_weight += weight
        if result.last_speech_end is not None:
            absolute = chunk.start_s + result.last_speech_end
            self.last_speech_end = max(self.last_speech_end or 0.0, absolute)
        self.previous = decode
        self.end_sample = chunk.logical_end_sample
        self.overlap_samples = 0

    def copy(self) -> CommittedTranscript:
        return replace(self, texts=list(self.texts))

    def to_result(self) -> TranscribeResult:
        confidence = self.weighted_confidence / self.total_weight if self.total_weight > 0 else 0.0
        return TranscribeResult(
            text=self.text,
            confidence=min(1.0, max(0.0, confidence)),
            last_speech_end=self.last_speech_end,
        )


def frame_rms(
    buffer: AudioBuffer, start_sample: int, end_sample: int, *, include_partial: bool = False,
) -> np.ndarray:
    """RMS of consecutive 20 ms frames in ``[start_sample, end_sample)``.

    ``include_partial`` includes any leftover samples as one more frame.
    """
    audio = buffer.get_audio_range_float32(start_sample, end_sample)
    frames = len(audio) // FRAME_SAMPLES
    if frames == 0:
        if len(audio) == 0:
            return np.zeros(0, dtype=np.float64)
        return np.array([np.sqrt(np.mean(np.square(audio, dtype=np.float64)))])
    shaped = audio[: frames * FRAME_SAMPLES].reshape(frames, FRAME_SAMPLES)
    rms = np.sqrt(np.mean(np.square(shaped, dtype=np.float64), axis=1))
    leftover = audio[frames * FRAME_SAMPLES:]
    if include_partial and len(leftover):
        rms = np.append(rms, np.sqrt(np.mean(np.square(leftover, dtype=np.float64))))
    return rms


def plan_seal(
    buffer: AudioBuffer,
    speech_activity: SpeechActivity,
    *,
    committed_end: int,
    overlap_samples: int = 0,
    total_samples: int,
    seal_after_s: float,
    chunk_s: float,
    overlap_s: float,
) -> tuple[AudioChunk, int] | None:
    """Return the next sealable chunk and the overlap the following tail needs.

    Seals during a confirmed pause between ``seal_after_s`` and ``chunk_s``
    past the committed end, cutting inside silence with no overlap. Without
    such a pause, force-seals near ``chunk_s`` at the quietest point and keeps
    ``overlap_s`` so the next decode can be stitched with ``text_for_chunk``.
    ``overlap_samples`` is the overlap a previous forced seal left pending; the
    sealed chunk re-hears it so a word cut at that boundary is not lost.
    """
    rate = AUDIO_SAMPLE_RATE
    earliest = committed_end + int(seal_after_s * rate)
    latest = committed_end + int(chunk_s * rate)
    if total_samples <= earliest:
        return None

    pause_start = speech_activity.silero_pause_start
    pause_end = min(speech_activity.processed_samples, total_samples)
    silence_samples = int(MIN_SEAL_SILENCE_S * rate)
    guard_samples = silence_samples // 2
    noise_floor = speech_activity.pause_noise_floor
    boundary = None
    if noise_floor is not None and pause_start is not None and pause_start > committed_end:
        if pause_end - pause_start >= silence_samples:
            midpoint = min(latest, (pause_start + pause_end) // 2)
            if midpoint >= max(earliest, pause_start + guard_samples):
                rms = frame_rms(buffer, midpoint - guard_samples, midpoint + guard_samples)
                limit = QUIET_NOISE_RATIO * max(noise_floor, SETTLED_ABS_FLOOR)
                if len(rms) and float(rms.max()) <= limit:
                    boundary = midpoint

    overlap = 0
    if boundary is None:
        if total_samples < latest + int(FORCE_SEAL_SEARCH_S * rate):
            return None
        boundary = find_quiet_boundary(
            buffer, latest, search_s=FORCE_SEAL_SEARCH_S, limit=total_samples,
        )
        boundary = max(committed_end + rate, boundary)
        overlap = max(0, int(overlap_s * rate))
    start = max(0, committed_end - overlap_samples)
    # The next tail may only re-hear audio this decode heard; otherwise it
    # would repeat words committed earlier that dedupe cannot match.
    overlap = min(overlap, boundary - start)
    chunk = AudioChunk(1, 1, start, boundary, committed_end, boundary)
    return chunk, overlap


def _resume_after(runs: list[tuple[int, int]], covered_end: int, floor: int) -> int | None:
    """A cut inside the first real pause whose following speech starts at or
    after ``covered_end``, or None when no such speech lies past ``floor``.

    ``runs`` may start before ``floor`` (in overlap), so speech that ended
    there still marks the start of a pause. The cut lies past ``floor`` unless
    the whole pause lies before it; then the decode heard only audio before
    ``floor`` and the caller decodes again from the cut.
    """
    silence = int(MIN_RECOVERY_SILENCE_S * AUDIO_SAMPLE_RATE)
    for index in range(1, len(runs)):
        pause_start, pause_end = runs[index - 1][1], runs[index][0]
        if pause_end < covered_end or pause_end - pause_start < silence:
            continue
        uncovered = sum(max(0, end - max(start, floor)) for start, end in runs[index:])
        if uncovered < int(MIN_UNCOVERED_SPEECH_S * AUDIO_SAMPLE_RATE):
            return None
        cut = max(covered_end, (pause_start + pause_end) // 2)
        if cut <= floor < pause_end:
            cut = floor + 1  # Still inside the pause: pause_end > floor.
        return cut
    return None


def holds_pause(speech_activity: SpeechActivity, chunk: AudioChunk) -> bool:
    """True when speech in ``chunk`` resumes after a pause in speech activity.

    A decode of such audio may stop at the pause, so it needs timestamps to
    show where it stopped.
    """
    runs = speech_activity.speech_runs(chunk.start_sample, chunk.end_sample)
    return _resume_after(runs, chunk.start_sample, chunk.logical_start_sample) is not None


def uncovered_start(speech_activity: SpeechActivity, decode: Decode) -> int | None:
    """Where to resume when ``decode`` stopped before later speech in its audio.

    A decode covers its audio up to its last speech end. Speech that starts
    after a pause beyond that point was never transcribed; a decode that heard
    nothing covered nothing. Returns a cut inside that pause, or None when the
    decode reached all speech (or no pause separates what it missed, so
    decoding the same audio again cannot help). A cut at or before the logical
    start means the decode heard only overlap. Pauses come from speech
    activity: Silero, or its energy fallback.
    """
    chunk, result = decode.chunk, decode.result
    covered_end = chunk.start_sample
    if result.last_speech_end is not None:
        covered_end += int(result.last_speech_end * AUDIO_SAMPLE_RATE)
    runs = speech_activity.speech_runs(chunk.start_sample, chunk.end_sample)
    return _resume_after(runs, covered_end, chunk.logical_start_sample)


def is_settled(buffer: AudioBuffer, decode: Decode, total_samples: int) -> bool:
    """True when nothing but silence arrived after ``decode``'s audio.

    A decode that covered all audio is trivially settled. Otherwise it must
    have heard ``SETTLED_GUARD_S`` of non-speech after its last speech (its
    whole window when it heard none). That stretch must be steady noise, and
    every later 20 ms frame must stay within 6 dB of its median. At most
    ``SETTLED_MAX_NEW_S`` of later audio may be covered. When in doubt this
    returns False and the caller decodes again.
    """
    chunk, result = decode.chunk, decode.result
    if total_samples < chunk.end_sample:
        return False
    if total_samples == chunk.end_sample:
        return True
    rate = AUDIO_SAMPLE_RATE
    if total_samples - chunk.end_sample > int(SETTLED_MAX_NEW_S * rate):
        return False
    speech_end = chunk.start_sample
    if result.last_speech_end is not None:
        speech_end = chunk.start_sample + int(result.last_speech_end * rate)
    if chunk.end_sample - speech_end < int(SETTLED_GUARD_S * rate):
        return False
    reference = frame_rms(buffer, speech_end, chunk.end_sample)
    new_audio = frame_rms(buffer, chunk.end_sample, total_samples, include_partial=True)
    if len(reference) == 0 or len(new_audio) == 0:
        return False
    floor = max(float(np.median(reference)), SETTLED_ABS_FLOOR)
    limit = SETTLED_NOISE_RATIO * floor
    if float(np.percentile(reference, 95)) > limit:
        return False  # The "non-speech" stretch holds a transient or speech.
    return float(new_audio.max()) <= limit


def can_predecode_pause(
    speech_activity: SpeechActivity,
    *,
    committed_end: int,
    total_samples: int,
    last_tail_end: int | None,
) -> bool:
    """True when speech has paused long enough to pre-decode the uncommitted tail."""
    pause_start = speech_activity.silero_pause_start
    if pause_start is None or pause_start <= committed_end:
        return False
    rate = AUDIO_SAMPLE_RATE
    if pause_start - committed_end < int(PREDECODE_MIN_AUDIO_S * rate):
        return False
    if total_samples - committed_end > int(PREDECODE_MAX_TAIL_S * rate):
        return False
    pause_end = min(speech_activity.processed_samples, total_samples)
    if pause_end - pause_start < int(PREDECODE_SILENCE_S * rate):
        return False
    if last_tail_end is not None and last_tail_end >= pause_start:
        return False
    return True


def can_promote_pause_cut(
    buffer: AudioBuffer,
    speech_activity: SpeechActivity,
    *,
    cut_sample: int,
    committed_end: int,
    total_samples: int,
) -> bool:
    """True when ``cut_sample`` sits safely inside a completed clean pause.

    Used to promote a completed pause pre-decode into committed text once
    speech has resumed, applying the same silence-duration and frame-RMS guard
    as ``plan_seal``.
    """
    noise_floor = speech_activity.pause_noise_floor
    if noise_floor is None or speech_activity.silero_pause_start is None:
        return False
    if cut_sample <= committed_end or cut_sample >= total_samples:
        return False
    if speech_activity.last_speech_sample is None or speech_activity.last_speech_sample <= cut_sample:
        return False
    rate = AUDIO_SAMPLE_RATE
    silence_samples = int(MIN_SEAL_SILENCE_S * rate)
    guard_samples = silence_samples // 2
    runs = speech_activity.speech_runs(committed_end, total_samples)
    for index in range(1, len(runs)):
        pause_start, pause_end = runs[index - 1][1], runs[index][0]
        if pause_start <= cut_sample <= pause_end:
            if (
                pause_end - pause_start < silence_samples
                or cut_sample - pause_start < guard_samples
                or pause_end - cut_sample < guard_samples
            ):
                return False
            rms = frame_rms(buffer, cut_sample - guard_samples, cut_sample + guard_samples)
            limit = QUIET_NOISE_RATIO * max(noise_floor, SETTLED_ABS_FLOOR)
            return len(rms) > 0 and float(rms.max()) <= limit
    return False


def is_pause_settled(
    buffer: AudioBuffer,
    speech_activity: SpeechActivity,
    decode: Decode,
    total_samples: int,
) -> bool:
    """True when ``decode`` can be reused at stop without missing new audio.

    Accepts either ``is_settled`` or a Silero-confirmed trailing pause with
    steady post-decay silence energy through ``total_samples``.
    """
    if is_settled(buffer, decode, total_samples):
        return True
    pause_start = speech_activity.silero_pause_start
    if pause_start is None:
        return False
    chunk = decode.chunk
    rate = AUDIO_SAMPLE_RATE
    if total_samples < chunk.end_sample:
        return False
    if total_samples - chunk.end_sample > int(SETTLED_MAX_NEW_S * rate):
        return False
    # Fail closed if substantial audio arrived without Silero processing.
    if speech_activity.processed_samples < total_samples - WINDOW_SAMPLES:
        return False
    if pause_start > chunk.end_sample - int(PREDECODE_SETTLED_GUARD_S * rate):
        return False
    ref_start = pause_start + int(PREDECODE_DECAY_GUARD_S * rate)
    if ref_start >= chunk.end_sample:
        return False
    reference = frame_rms(buffer, ref_start, chunk.end_sample)
    new_audio = frame_rms(buffer, chunk.end_sample, total_samples, include_partial=True)
    if len(reference) == 0:
        return False
    floor = max(
        float(np.median(reference)),
        speech_activity.pause_noise_floor or 0.0,
        SETTLED_ABS_FLOOR,
    )
    limit = QUIET_NOISE_RATIO * floor
    if float(np.percentile(reference, 95)) > limit:
        return False
    return len(new_audio) == 0 or float(new_audio.max()) <= limit
