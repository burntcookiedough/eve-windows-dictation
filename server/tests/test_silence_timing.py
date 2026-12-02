"""Controlled-clock coverage of the real silence monitor and terminal frames."""

import asyncio
import struct
from types import SimpleNamespace
from unittest.mock import AsyncMock

import numpy as np
import pytest

import audio.buffer as buffer_module
import audio.speech_activity as activity_module
import websocket.handler as handler
from session.context import SessionContext
from session.state import SessionState
from websocket.sender import FrameSender


class _TickComplete(Exception):
    """Stop a nonterminal monitor after exactly one clock-controlled check."""


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "now,audio_start,last_speech,audio_gap,expected_close",
    [
        (110.0, 110.0, None, 0.0, False),  # Ten-second microphone startup.
        (114.999, 110.0, None, 0.0, False),
        (115.0, 110.0, None, 0.0, True),
        (129.999, None, None, 0.0, False),  # Preserve no-audio grace.
        (130.0, None, None, 0.0, True),
        (112.999, 100.0, 108.0, 0.0, False),
        (113.0, 100.0, 108.0, 0.0, True),
        (112.0, 110.0, 111.0, 4.999, False),
        (112.0, 110.0, 111.0, 5.0, True),  # Independent audio reception timeout.
        (0.0, 0.0, None, 0.0, False),  # Zero is a valid monotonic timestamp.
        (5.0, 0.0, None, 0.0, True),
    ],
)
async def test_silence_monitor_clock_boundaries(
    monkeypatch, now, audio_start, last_speech, audio_gap, expected_close,
) -> None:
    """Startup delay must not consume speech silence, while other clocks retain their bounds."""
    clock = SimpleNamespace(monotonic=lambda: now)
    monkeypatch.setattr(handler, "time", clock)
    monkeypatch.setattr(buffer_module, "time", clock)
    context = SessionContext(silence_timeout=5.0, started_at=100.0)
    context.state_machine.transition_to(SessionState.STARTED)
    context.audio_start_time = audio_start
    context.last_speech_time = last_speech
    if audio_start is not None:
        context.audio_buffer.append(0, np.zeros(160, dtype=np.int16))
        context.audio_buffer._last_audio_time = now - audio_gap
        context.state_machine.transition_to(SessionState.STREAMING)

    ticks = 0

    async def next_tick(delay):
        nonlocal ticks
        assert delay == 0.5
        ticks += 1
        if ticks > 1:
            raise _TickComplete

    # Replace only this module's asyncio reference; never alter the event-loop clock.
    monkeypatch.setattr(handler, "asyncio", SimpleNamespace(
        sleep=next_tick, wait_for=asyncio.wait_for,
    ))
    socket = SimpleNamespace(send_json=AsyncMock(), close=AsyncMock())
    processor = SimpleNamespace(transcribe_final=AsyncMock(return_value=SimpleNamespace(
        text="", confidence=0.0, transcription_time=0.0, audio_duration=0.0,
    )))
    try:
        if expected_close:
            await handler._silence_monitor_loop(socket, FrameSender(socket, context.session_id), context, processor)
            assert context.state_machine.state == SessionState.CLOSED
            frames = [call.args[0] for call in socket.send_json.await_args_list]
            assert [frame["type"] for frame in frames] == ["final", "closing"]
            assert frames[-1]["reason"] == "silence_timeout"
            processor.transcribe_final.assert_awaited_once()
            socket.close.assert_awaited_once()
        else:
            with pytest.raises(_TickComplete):
                await handler._silence_monitor_loop(socket, FrameSender(socket, context.session_id), context, processor)
            assert context.state_machine.is_accepting_audio()
            processor.transcribe_final.assert_not_awaited()
            socket.send_json.assert_not_awaited()
            socket.close.assert_not_awaited()
    finally:
        context.audio_buffer.close()


@pytest.mark.parametrize("timeout", [5.0, 300.0])
async def test_streamed_speech_clock_survives_continuous_input_and_stops_at_configured_timeout(
    monkeypatch, timeout,
):
    class Detector:
        def probabilities(self, frames):
            # Detect synthetic quiet speech well below the fallback energy gate.
            return np.where(np.any(frames != 0, axis=1), 0.51, 0.02)

    monkeypatch.setattr(activity_module, "_SileroStream", Detector)
    now = 100.0
    clock = SimpleNamespace(monotonic=lambda: now)
    monkeypatch.setattr(handler, "time", clock)
    monkeypatch.setattr(buffer_module, "time", clock)
    context = SessionContext(silence_timeout=timeout, started_at=now)
    context.state_machine.transition_to(SessionState.STARTED)
    socket = SimpleNamespace(send_json=AsyncMock(), close=AsyncMock())
    sender = FrameSender(socket, context.session_id)
    processor = SimpleNamespace(transcribe_final=AsyncMock(return_value=SimpleNamespace(
        text="", confidence=0.0, transcription_time=0.0, audio_duration=0.0,
    )))
    ticks = 0

    async def next_tick(delay):
        nonlocal ticks
        assert delay == 0.5
        ticks += 1
        if ticks > 1:
            raise _TickComplete

    monkeypatch.setattr(handler, "asyncio", SimpleNamespace(
        sleep=next_tick, wait_for=asyncio.wait_for,
    ))
    sequence = 0

    async def send(samples):
        nonlocal sequence
        pcm = struct.pack(">HHB", sequence, len(samples), 0) + samples.astype("<i2").tobytes()
        assert not await handler._handle_audio_frame(pcm, sender, context)
        sequence += 1

    async def assert_still_streaming():
        nonlocal ticks
        ticks = 0
        with pytest.raises(_TickComplete):
            await handler._silence_monitor_loop(socket, sender, context, processor)
        processor.transcribe_final.assert_not_awaited()

    try:
        speech = np.full(3200, 50, dtype=np.int16)
        silence = np.zeros(3200, dtype=np.int16)
        # Exceed the configured silence timeout from session start.
        for index in range(int(timeout * 5) + 5):
            now = 100.0 + index * 0.2
            await send(speech)
        await assert_still_streaming()

        # A short pause followed by resumed quiet speech advances the same clock.
        await send(silence)
        before_resume = context.last_speech_time
        await send(speech)
        await send(silence)  # Flush the remainder of the last speech window.
        endpoint = context.last_speech_time
        assert endpoint > before_resume
        assert endpoint == pytest.approx(
            context.audio_start_time + context.speech_activity.last_speech_sample / 16000,
        )
        now = endpoint + timeout - 0.001
        await send(silence)  # Keep the transport timeout independent.
        await assert_still_streaming()
        assert context.last_speech_time == endpoint
        now = endpoint + timeout
        ticks = 0
        await handler._silence_monitor_loop(socket, sender, context, processor)

        processor.transcribe_final.assert_awaited_once()
        frames = [call.args[0] for call in socket.send_json.await_args_list]
        assert [frame["type"] for frame in frames[-2:]] == ["final", "closing"]
        assert frames[-1]["reason"] == "silence_timeout"
    finally:
        context.audio_buffer.close()


@pytest.mark.asyncio
async def test_disabled_silence_timeout_keeps_session_active_past_quick_pause(
    monkeypatch,
) -> None:
    """Long/hold sessions (silence_timeout=None) survive >15s pauses, while Quick toggle (15s) stops."""
    class Detector:
        def probabilities(self, frames):
            return np.where(np.any(frames != 0, axis=1), 0.51, 0.02)

    monkeypatch.setattr(activity_module, "_SileroStream", Detector)
    now = 100.0
    clock = SimpleNamespace(monotonic=lambda: now)
    monkeypatch.setattr(handler, "time", clock)
    monkeypatch.setattr(buffer_module, "time", clock)

    ticks = 0

    async def next_tick(delay):
        nonlocal ticks
        assert delay == 0.5
        ticks += 1
        if ticks > 1:
            raise _TickComplete

    monkeypatch.setattr(handler, "asyncio", SimpleNamespace(
        sleep=next_tick, wait_for=asyncio.wait_for,
    ))

    long_context = SessionContext(silence_timeout=None, started_at=now)
    long_context.state_machine.transition_to(SessionState.STARTED)
    long_socket = SimpleNamespace(send_json=AsyncMock(), close=AsyncMock())
    long_sender = FrameSender(long_socket, long_context.session_id)
    long_processor = SimpleNamespace(transcribe_final=AsyncMock())

    quick_context = SessionContext(silence_timeout=15.0, started_at=now)
    quick_context.state_machine.transition_to(SessionState.STARTED)
    quick_socket = SimpleNamespace(send_json=AsyncMock(), close=AsyncMock())
    quick_sender = FrameSender(quick_socket, quick_context.session_id)
    quick_processor = SimpleNamespace(transcribe_final=AsyncMock(return_value=SimpleNamespace(
        text="", confidence=0.0, transcription_time=0.0, audio_duration=0.0,
    )))

    try:
        speech = np.full(3200, 50, dtype=np.int16)
        silence = np.zeros(3200, dtype=np.int16)
        seq = 0
        for samples in (speech, silence):
            pcm = struct.pack(">HHB", seq, len(samples), 0) + samples.astype("<i2").tobytes()
            assert not await handler._handle_audio_frame(pcm, long_sender, long_context)
            assert not await handler._handle_audio_frame(pcm, quick_sender, quick_context)
            seq += 1

        # Advance 20s (>15s Quick default) and 400s (>300s legacy hold timeout) while silent PCM keeps streaming.
        for pause_s in (20.0, 400.0):
            now = long_context.last_speech_time + pause_s
            pcm = struct.pack(">HHB", seq, len(silence), 0) + silence.astype("<i2").tobytes()
            assert not await handler._handle_audio_frame(pcm, long_sender, long_context)
            seq += 1
            ticks = 0
            with pytest.raises(_TickComplete):
                await handler._silence_monitor_loop(
                    long_socket, long_sender, long_context, long_processor,
                )
            assert long_context.state_machine.is_accepting_audio()
            long_processor.transcribe_final.assert_not_awaited()
            long_socket.send_json.assert_not_awaited()
            long_socket.close.assert_not_awaited()

        # Quick toggle with silence_timeout=15s auto-stops once 15s of speech silence elapses.
        now = quick_context.last_speech_time + 15.0
        pcm = struct.pack(">HHB", seq, len(silence), 0) + silence.astype("<i2").tobytes()
        assert not await handler._handle_audio_frame(pcm, quick_sender, quick_context)
        ticks = 0
        await handler._silence_monitor_loop(
            quick_socket, quick_sender, quick_context, quick_processor,
        )
        quick_processor.transcribe_final.assert_awaited_once()
        frames = [call.args[0] for call in quick_socket.send_json.await_args_list]
        assert frames[-1]["reason"] == "silence_timeout"
        quick_socket.close.assert_awaited_once()
    finally:
        long_context.audio_buffer.close()
        quick_context.audio_buffer.close()


@pytest.mark.asyncio
@pytest.mark.parametrize("sent_audio", [False, True])
async def test_disabled_silence_timeout_still_enforces_audio_reception_timeouts(
    monkeypatch, sent_audio: bool,
) -> None:
    """When silence_timeout is None, missing initial audio and stalled streams still time out."""
    now = 100.0
    clock = SimpleNamespace(monotonic=lambda: now)
    monkeypatch.setattr(handler, "time", clock)
    monkeypatch.setattr(buffer_module, "time", clock)

    async def sleep_once(delay):
        assert delay == 0.5

    monkeypatch.setattr(handler, "asyncio", SimpleNamespace(
        sleep=sleep_once, wait_for=asyncio.wait_for,
    ))

    context = SessionContext(silence_timeout=None, started_at=now)
    context.state_machine.transition_to(SessionState.STARTED)
    socket = SimpleNamespace(send_json=AsyncMock(), close=AsyncMock())
    sender = FrameSender(socket, context.session_id)
    processor = SimpleNamespace(transcribe_final=AsyncMock(return_value=SimpleNamespace(
        text="", confidence=0.0, transcription_time=0.0, audio_duration=0.0,
    )))

    try:
        if sent_audio:
            samples = np.zeros(3200, dtype=np.int16)
            pcm = struct.pack(">HHB", 0, len(samples), 0) + samples.astype("<i2").tobytes()
            assert not await handler._handle_audio_frame(pcm, sender, context)

        now = 100.0 + handler.FIRST_AUDIO_TIMEOUT_SECONDS
        await handler._silence_monitor_loop(socket, sender, context, processor)
        assert context.state_machine.state == SessionState.CLOSED
        frames = [call.args[0] for call in socket.send_json.await_args_list]
        assert frames[-1]["reason"] == "silence_timeout"
        socket.close.assert_awaited_once()
    finally:
        context.audio_buffer.close()
