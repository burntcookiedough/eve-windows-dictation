"""Real WebSocket handler lifecycle tests with backing file deletion and lease management."""

import asyncio
import json
import os
import struct
import threading
from collections.abc import Callable
from types import SimpleNamespace
from unittest.mock import MagicMock

import numpy as np
import pytest
from starlette.websockets import WebSocketDisconnect

import websocket.handler as handler_module
import websocket.sender as sender_module
from audio.buffer import AudioBuffer
from config import Settings
from protocol.frames import ClosingReason
from session.context import SessionContext
from session.manager import SessionManager
from session.state import SessionState
from transcription.processor import TranscriptionResult, TranscribeResult


async def _wait_until(predicate: Callable[[], bool]) -> None:
    """Fail promptly if the handler never reaches the expected test state."""
    async def poll() -> None:
        while not predicate():
            await asyncio.sleep(0.005)

    await asyncio.wait_for(poll(), timeout=2.0)


class TrackedAudioBuffer(AudioBuffer):
    """AudioBuffer subclass tracking actual filesystem backing paths upon rollover."""

    def __init__(self, *args, **kwargs) -> None:
        super().__init__(*args, **kwargs)
        self.observed_backing_path: str | None = None
        self.first_append_event = asyncio.Event()
        self.fail_on_append = False

    def append(self, sequence: int, samples: np.ndarray) -> None:
        if self.fail_on_append:
            raise OSError("Simulated ENOSPC storage failure")
        super().append(sequence, samples)
        if self.observed_backing_path is None and self._file is not None:
            name = getattr(self._file, "name", None)
            if not name and hasattr(self._file, "_file"):
                name = getattr(self._file._file, "name", None)
            if isinstance(name, str) and os.path.isabs(name):
                self.observed_backing_path = name
        try:
            loop = asyncio.get_running_loop()
            loop.call_soon_threadsafe(self.first_append_event.set)
        except RuntimeError:
            pass


class _LifecycleWebSocket:
    """Mock WebSocket simulating client interactions with queue-driven messages."""

    def __init__(self, messages: list[dict | BaseException] | None = None) -> None:
        self.accepted = False
        self.closed = False
        self.close_code: int | None = None
        self.sent_messages: list[str | bytes] = []
        self._inbox: asyncio.Queue[dict | BaseException] = asyncio.Queue()
        if messages:
            for msg in messages:
                self._inbox.put_nowait(msg)
        self._closed_event = asyncio.Event()

    def queue_message(self, msg: dict | BaseException) -> None:
        self._inbox.put_nowait(msg)

    async def accept(self) -> None:
        self.accepted = True

    async def close(self, code: int = 1000) -> None:
        self.closed = True
        self.close_code = code
        self._closed_event.set()
        self._inbox.put_nowait(WebSocketDisconnect(code=code))

    async def send_json(self, data: dict) -> None:
        self.sent_messages.append(json.dumps(data))

    async def send_text(self, data: str) -> None:
        self.sent_messages.append(data)

    async def send_bytes(self, data: bytes) -> None:
        self.sent_messages.append(data)

    async def receive(self) -> dict:
        item = await self._inbox.get()
        if isinstance(item, BaseException):
            raise item
        return item


class _LifecycleProcessor:
    def __init__(self, context: SessionContext) -> None:
        self.context = context
        self.closed = False
        self.transcribe_final_calls = 0
        self.transcribe_partial_calls = 0
        self.in_final_event = asyncio.Event()
        self.final_gate = asyncio.Event()
        self.raise_in_final = False
        self.in_partial_event = asyncio.Event()
        self.partial_gate = asyncio.Event()
        self.raise_vram_in_partial = False
        self.partial_result_text: str | None = None

    async def transcribe_partial(self) -> TranscriptionResult | None:
        self.transcribe_partial_calls += 1
        self.in_partial_event.set()
        if hasattr(self, "_wait_partial_gate") and self._wait_partial_gate:
            await self.partial_gate.wait()
        if getattr(self, "raise_vram_in_partial", False):
            from transcription.errors import VramExhaustedError
            raise VramExhaustedError()
        if self.partial_result_text is not None:
            return TranscriptionResult(
                text=self.partial_result_text,
                confidence=0.8,
                is_empty=False,
                transcription_time=0.01,
                audio_duration=1.0,
                last_speech_end=1.0,
            )
        return None

    async def transcribe_final(self, progress_callback=None) -> TranscriptionResult:
        self.transcribe_final_calls += 1
        self.in_final_event.set()
        if hasattr(self, "_wait_final_gate") and self._wait_final_gate:
            await self.final_gate.wait()
        if self.raise_in_final:
            raise RuntimeError("Simulated model engine failure during finalization")
        return TranscriptionResult(
            text="final transcript",
            confidence=0.9,
            is_empty=False,
            transcription_time=0.01,
            audio_duration=1.0,
            last_speech_end=1.0,
        )

    def close(self) -> None:
        self.closed = True


def _make_audio_frame(seq: int, samples: np.ndarray) -> dict:
    """Create binary audio frame for websocket receive."""
    raw_pcm = samples.astype("<i2").tobytes()
    # Header: sequence(u16), sample_count(u16), flags(u8=0) in big-endian
    header = struct.pack(">HHB", seq, len(samples), 0)
    return {"type": "websocket.receive", "bytes": header + raw_pcm}


def _make_control_frame(msg_type: str, **kwargs) -> dict:
    payload = {"frame": "control", "type": msg_type, **kwargs}
    return {"type": "websocket.receive", "text": json.dumps(payload)}


@pytest.fixture
def lifecycle_env(monkeypatch: pytest.MonkeyPatch):
    manager = SessionManager(max_sessions=5)
    settings = Settings(start_timeout=5.0, partial_emission_interval=0.1)
    runtime = SimpleNamespace(status=lambda: SimpleNamespace(kind="ready"))

    tracked_buffers: list[TrackedAudioBuffer] = []
    original_create_session = manager.create_session

    def tracked_create_session() -> SessionContext:
        ctx = original_create_session()
        # Swap fresh buffer with small resident cap (128 bytes) before frames arrive
        # and before processor is created, forcing disk rollover on first audio append
        ctx.audio_buffer.close()
        tracked_buf = TrackedAudioBuffer(_max_resident_bytes=128)
        ctx.audio_buffer = tracked_buf
        tracked_buffers.append(tracked_buf)
        return ctx

    manager.create_session = tracked_create_session

    monkeypatch.setattr(handler_module, "get_session_manager", lambda: manager)
    monkeypatch.setattr(handler_module, "get_settings", lambda: settings)
    monkeypatch.setattr(handler_module, "get_model_runtime", lambda: runtime)
    monkeypatch.setattr(handler_module, "runtime_accepts_sessions", lambda status: True)

    return SimpleNamespace(manager=manager, settings=settings, tracked_buffers=tracked_buffers)


@pytest.mark.parametrize("flag", [None, False, True])
async def test_handler_only_emits_live_drafts_on_opt_in_and_final_hears_ordered_pcm(
    lifecycle_env, monkeypatch, flag,
):
    import transcription.processor as processor_module

    lease_closed = MagicMock()
    native_audio = []
    tick_done = asyncio.Event()

    def transcribe(audio, **kwargs):
        native_audio.append(audio.copy())
        return TranscribeResult("synthetic speech", 0.9, len(audio) / 16000)

    session = SimpleNamespace(transcribe=transcribe)
    runtime = SimpleNamespace(open_session=lambda _: SimpleNamespace(session=session, close=lease_closed))
    monkeypatch.setattr(processor_module, "get_model_runtime", lambda: runtime)
    monkeypatch.setattr(processor_module, "get_settings", lambda: lifecycle_env.settings)

    async def observed_tick(self):
        result = await original_tick(self)
        if self._context.audio_buffer.sample_count:
            tick_done.set()
        return result

    original_tick = processor_module.TranscriptionProcessor.transcribe_partial
    monkeypatch.setattr(processor_module.TranscriptionProcessor, "transcribe_partial", observed_tick)

    start_options = {} if flag is None else {"speculative_partials": flag}
    first = np.full(3200, 1000, dtype=np.int16)
    drain = np.full(1600, 1500, dtype=np.int16)
    socket = _LifecycleWebSocket([
        _make_control_frame("start", silence_timeout=5.0, **start_options),
        _make_audio_frame(0, first),
    ])
    task = asyncio.create_task(handler_module.websocket_handler(socket))
    try:
        await asyncio.wait_for(tick_done.wait(), timeout=2)
        assert len(native_audio) == int(flag is True)
        socket.queue_message(_make_audio_frame(1, drain))
        socket.queue_message(_make_control_frame("stop"))
        await asyncio.wait_for(task, timeout=2)

        frames = [json.loads(message) for message in socket.sent_messages]
        drafts = ["partial"] if flag is True else []
        assert [frame["type"] for frame in frames] == ["ready", *drafts, "final", "closing"]
        assert frames[-1]["reason"] == "stop_received"
        assert len(native_audio) == int(flag is True) + 1
        np.testing.assert_array_equal(native_audio[-1], np.concatenate((first, drain)) / 32768)
        lease_closed.assert_called_once()
        assert lifecycle_env.manager.active_count == 0
    finally:
        task.cancel()
        await asyncio.gather(task, return_exceptions=True)


@pytest.mark.asyncio
async def test_handler_client_disconnect_cleans_backing_storage_and_leases(
    lifecycle_env, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Client disconnect triggers outer teardown, deleting spool files and releasing leases."""
    created_processors: list[_LifecycleProcessor] = []

    def make_processor(ctx):
        proc = _LifecycleProcessor(ctx)
        created_processors.append(proc)
        return proc

    monkeypatch.setattr(handler_module, "TranscriptionProcessor", make_processor)

    # 500 samples of int16 = 1000 bytes > 128 bytes resident cap (forces disk rollover)
    samples = np.arange(500, dtype=np.int16)
    ws = _LifecycleWebSocket([
        _make_control_frame("start", silence_timeout=30.0),
        _make_audio_frame(0, samples),
        WebSocketDisconnect(code=1006),
    ])

    await handler_module.websocket_handler(ws)

    assert ws.closed is True
    assert len(created_processors) == 1
    processor = created_processors[0]
    assert processor.closed is True
    assert lifecycle_env.manager.active_count == 0

    # Backing storage rollover verified and unlinked from filesystem
    buf = lifecycle_env.tracked_buffers[0]
    assert buf.observed_backing_path is not None
    assert os.path.isabs(buf.observed_backing_path)
    assert not os.path.exists(buf.observed_backing_path)
    assert processor.context.state_machine.state == SessionState.CLOSED
    assert processor.context.audio_buffer.sample_count == 0
    assert processor.context.audio_buffer._file is None


@pytest.mark.asyncio
async def test_handler_capture_cancellation_cleans_storage_and_leases(
    lifecycle_env, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Handler task cancellation during capture executes outer finally teardown completely."""
    created_processors: list[_LifecycleProcessor] = []

    def make_processor(ctx):
        proc = _LifecycleProcessor(ctx)
        created_processors.append(proc)
        return proc

    monkeypatch.setattr(handler_module, "TranscriptionProcessor", make_processor)

    ws = _LifecycleWebSocket([
        _make_control_frame("start", silence_timeout=30.0),
        _make_audio_frame(0, np.ones(500, dtype=np.int16)),
    ])

    task = asyncio.create_task(handler_module.websocket_handler(ws))

    # Wait on explicit event for first audio frame append
    await _wait_until(lambda: bool(lifecycle_env.tracked_buffers))
    buf = lifecycle_env.tracked_buffers[0]
    await buf.first_append_event.wait()

    # Backing file exists on disk during capture
    assert buf.observed_backing_path is not None
    assert os.path.exists(buf.observed_backing_path)

    # Cancel handler task during capture
    task.cancel()
    with pytest.raises(asyncio.CancelledError):
        await task

    assert len(created_processors) == 1
    processor = created_processors[0]
    assert processor.closed is True
    assert lifecycle_env.manager.active_count == 0

    # Backing storage unlinked from filesystem upon capture cancellation
    assert not os.path.exists(buf.observed_backing_path)
    assert processor.context.state_machine.state == SessionState.CLOSED
    assert processor.context.audio_buffer.sample_count == 0
    assert processor.context.audio_buffer._file is None


@pytest.mark.asyncio
async def test_handler_finalization_cancellation_cleans_storage_and_leases(
    lifecycle_env, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Handler task cancellation during long finalization cleanly deletes storage and releases leases."""
    created_processors: list[_LifecycleProcessor] = []

    def make_processor(ctx):
        proc = _LifecycleProcessor(ctx)
        proc._wait_final_gate = True
        created_processors.append(proc)
        return proc

    monkeypatch.setattr(handler_module, "TranscriptionProcessor", make_processor)

    ws = _LifecycleWebSocket([
        _make_control_frame("start", silence_timeout=30.0),
        _make_audio_frame(0, np.ones(500, dtype=np.int16)),
        _make_control_frame("stop"),
    ])

    task = asyncio.create_task(handler_module.websocket_handler(ws))

    await _wait_until(lambda: bool(created_processors))
    processor = created_processors[0]
    buf = lifecycle_env.tracked_buffers[0]

    # Wait until finalization has begun and transcribe_final is in-flight
    await processor.in_final_event.wait()
    assert buf.observed_backing_path is not None
    assert os.path.exists(buf.observed_backing_path)

    # Cancel handler task while transcribe_final is awaiting
    task.cancel()
    with pytest.raises(asyncio.CancelledError):
        await task

    assert processor.closed is True
    assert lifecycle_env.manager.active_count == 0

    # Backing storage unlinked from filesystem upon finalization cancellation
    assert not os.path.exists(buf.observed_backing_path)
    assert processor.context.state_machine.state == SessionState.CLOSED
    assert processor.context.audio_buffer.sample_count == 0
    assert processor.context.audio_buffer._file is None


@pytest.mark.asyncio
async def test_handler_normal_stop_cleans_backing_storage_before_delayed_send_final(
    lifecycle_env, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Finalization clears backing storage BEFORE waiting on network socket transmission."""
    created_processors: list[_LifecycleProcessor] = []
    buffer_state_at_send_final: dict[str, object] = {}

    def make_processor(ctx):
        proc = _LifecycleProcessor(ctx)
        created_processors.append(proc)
        return proc

    monkeypatch.setattr(handler_module, "TranscriptionProcessor", make_processor)

    original_send_final = handler_module.FrameSender.send_final

    async def mock_send_final(self, *args, **kwargs):
        buf = lifecycle_env.tracked_buffers[0]
        buffer_state_at_send_final["observed_path"] = buf.observed_backing_path
        buffer_state_at_send_final["exists_on_disk"] = (
            os.path.exists(buf.observed_backing_path) if buf.observed_backing_path else None
        )
        buffer_state_at_send_final["sample_count"] = buf.sample_count
        buffer_state_at_send_final["file"] = buf._file
        buffer_state_at_send_final["closed"] = buf._closed
        # Delayed network transmission simulation
        await asyncio.sleep(0.02)
        await original_send_final(self, *args, **kwargs)

    monkeypatch.setattr(handler_module.FrameSender, "send_final", mock_send_final)

    ws = _LifecycleWebSocket([
        _make_control_frame("start", silence_timeout=30.0),
        _make_audio_frame(0, np.ones(500, dtype=np.int16)),
        _make_control_frame("stop"),
    ])

    await handler_module.websocket_handler(ws)

    assert len(created_processors) == 1
    processor = created_processors[0]
    assert processor.closed is True
    assert processor.transcribe_final_calls == 1

    # Invariant: backing disk file was already unlinked BEFORE send_final executed
    assert buffer_state_at_send_final["observed_path"] is not None
    assert buffer_state_at_send_final["exists_on_disk"] is False
    assert buffer_state_at_send_final["sample_count"] == 0
    assert buffer_state_at_send_final["file"] is None
    assert buffer_state_at_send_final["closed"] is True


@pytest.mark.asyncio
async def test_handler_storage_append_error_cleans_storage_and_leases(
    lifecycle_env, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Storage write failure during append unlinks temporary files and releases leases."""
    created_processors: list[_LifecycleProcessor] = []

    def make_processor(ctx):
        proc = _LifecycleProcessor(ctx)
        created_processors.append(proc)
        return proc

    monkeypatch.setattr(handler_module, "TranscriptionProcessor", make_processor)

    ws = _LifecycleWebSocket([
        _make_control_frame("start", silence_timeout=30.0),
        _make_audio_frame(0, np.ones(500, dtype=np.int16)),
    ])

    task = asyncio.create_task(handler_module.websocket_handler(ws))

    await _wait_until(lambda: bool(lifecycle_env.tracked_buffers))
    buf = lifecycle_env.tracked_buffers[0]
    await buf.first_append_event.wait()

    # Backing file exists on disk prior to error
    path = buf.observed_backing_path
    assert path is not None
    assert os.path.exists(path)

    # Trigger storage append error on next audio frame
    buf.fail_on_append = True
    ws.queue_message(_make_audio_frame(1, np.ones(500, dtype=np.int16)))

    await task

    assert len(created_processors) == 1
    processor = created_processors[0]
    assert processor.closed is True
    assert lifecycle_env.manager.active_count == 0

    # Backing storage unlinked from filesystem after storage append error
    assert not os.path.exists(path)
    assert processor.context.state_machine.state == SessionState.CLOSED
    assert processor.context.audio_buffer.sample_count == 0
    assert processor.context.audio_buffer._file is None


@pytest.mark.parametrize("stall", ["partial", "error", "close"])
async def test_stalled_transport_cannot_pin_finalization_or_spooled_audio(lifecycle_env, monkeypatch, stall):
    entered = asyncio.Event()
    processors = []
    monkeypatch.setattr(sender_module, "FRAME_SEND_TIMEOUT_SECONDS", 0.02, raising=False)
    monkeypatch.setattr(handler_module, "FRAME_SEND_TIMEOUT_SECONDS", 0.02, raising=False)

    def make_processor(ctx):
        processor = _LifecycleProcessor(ctx)
        processor.partial_result_text = "available synthetic words"
        processors.append(processor)
        return processor

    monkeypatch.setattr(handler_module, "TranscriptionProcessor", make_processor)

    class StalledSocket(_LifecycleWebSocket):
        async def send_json(self, data):
            if data.get("type") == stall:
                entered.set()
                await asyncio.Event().wait()
            await super().send_json(data)

        async def close(self, code=1000):
            if stall == "close":
                entered.set()
                await asyncio.Event().wait()
            await super().close(code)

    socket = StalledSocket([
        _make_control_frame("start", silence_timeout=30.0),
        _make_audio_frame(0, np.ones(500, dtype=np.int16)),
    ])
    task = asyncio.create_task(handler_module.websocket_handler(socket))
    try:
        await _wait_until(lambda: bool(lifecycle_env.tracked_buffers))
        buffer = lifecycle_env.tracked_buffers[0]
        await asyncio.wait_for(buffer.first_append_event.wait(), timeout=2.0)
        path = buffer.observed_backing_path
        assert path and os.path.exists(path)
        if stall == "partial":
            await asyncio.wait_for(entered.wait(), 1)
            socket.queue_message(_make_control_frame("stop"))
        else:
            socket.queue_message({"type": "websocket.receive", "bytes": b"bad"})
            await asyncio.wait_for(entered.wait(), 1)
            # Fatal capture data must be released before blocked network I/O.
            assert not os.path.exists(path)
        await asyncio.wait_for(asyncio.shield(task), 1)
        assert not os.path.exists(path)
        assert processors[0].closed
        assert lifecycle_env.manager.active_count == 0
        if stall == "partial":
            assert processors[0].transcribe_final_calls == 1
            frames = [json.loads(message) for message in socket.sent_messages]
            assert sum(frame.get("type") == "final" for frame in frames) == 1
            assert not any(frame.get("type") == "partial" for frame in frames)
    finally:
        task.cancel()
        try:
            await asyncio.wait_for(task, 0.1)
        except (asyncio.CancelledError, TimeoutError):
            pass


@pytest.mark.asyncio
@pytest.mark.parametrize("trace_enabled", [False, True])
async def test_handler_final_inference_error_cleans_storage_and_leases(
    lifecycle_env, trace_enabled, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Inference failure delivers an error and cleans storage, with diagnostics on/off."""
    if trace_enabled:
        monkeypatch.setenv("MURMUR_PERF_TRACE", "1")
    else:
        monkeypatch.delenv("MURMUR_PERF_TRACE", raising=False)
    created_processors: list[_LifecycleProcessor] = []

    def make_processor(ctx):
        proc = _LifecycleProcessor(ctx)
        proc.raise_in_final = True
        created_processors.append(proc)
        return proc

    monkeypatch.setattr(handler_module, "TranscriptionProcessor", make_processor)

    ws = _LifecycleWebSocket([
        _make_control_frame("start", silence_timeout=30.0),
        _make_audio_frame(0, np.ones(500, dtype=np.int16)),
    ])

    task = asyncio.create_task(handler_module.websocket_handler(ws))

    await _wait_until(lambda: bool(lifecycle_env.tracked_buffers))
    buf = lifecycle_env.tracked_buffers[0]
    await buf.first_append_event.wait()

    path = buf.observed_backing_path
    assert path is not None
    assert os.path.exists(path)

    # Queue stop frame to trigger finalization with inference failure
    ws.queue_message(_make_control_frame("stop"))

    await task

    assert len(created_processors) == 1
    processor = created_processors[0]
    assert processor.closed is True
    assert lifecycle_env.manager.active_count == 0

    frames = [json.loads(message) for message in ws.sent_messages if isinstance(message, str)]
    finals = [frame for frame in frames if frame.get("type") == "final"]
    assert finals == []
    assert [frame["type"] for frame in frames][-2:] == ["error", "closing"]
    assert frames[-2]["code"] == "internal"

    # Backing file unlinked despite final inference error
    assert not os.path.exists(path)
    assert processor.context.state_machine.state == SessionState.CLOSED
    assert processor.context.audio_buffer.sample_count == 0
    assert processor.context.audio_buffer._file is None


@pytest.mark.asyncio
async def test_handler_silence_timeout_cleans_backing_storage_and_leases(
    lifecycle_env, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Silence monitor cycle triggers session teardown, deleting backing storage and closing leases."""
    created_processors: list[_LifecycleProcessor] = []

    def make_processor(ctx):
        proc = _LifecycleProcessor(ctx)
        created_processors.append(proc)
        return proc

    monkeypatch.setattr(handler_module, "TranscriptionProcessor", make_processor)

    ws = _LifecycleWebSocket([
        _make_control_frame("start", silence_timeout=0.2),
        _make_audio_frame(0, np.ones(500, dtype=np.int16)),
    ])

    task = asyncio.create_task(handler_module.websocket_handler(ws))

    await _wait_until(lambda: bool(lifecycle_env.tracked_buffers))
    buf = lifecycle_env.tracked_buffers[0]
    await buf.first_append_event.wait()

    path = buf.observed_backing_path
    assert path is not None
    assert os.path.exists(path)

    # Real 0.5s silence monitor cycle runs and detects audio gap >= 0.2s
    await task

    assert len(created_processors) == 1
    processor = created_processors[0]
    assert processor.closed is True
    assert processor.transcribe_final_calls == 1
    assert lifecycle_env.manager.active_count == 0

    # Backing storage unlinked upon silence timeout teardown
    assert not os.path.exists(path)
    assert processor.context.state_machine.state == SessionState.CLOSED
    assert processor.context.audio_buffer.sample_count == 0
    assert processor.context.audio_buffer._file is None
    # Verify closing frame reason was silence timeout
    closing_frames = [
        json.loads(msg) for msg in ws.sent_messages
        if isinstance(msg, str) and "closing" in msg
    ]
    assert any(cf.get("reason") == ClosingReason.SILENCE_TIMEOUT.value for cf in closing_frames)


@pytest.mark.asyncio
async def test_handler_background_exception_guarantees_lease_closure_and_cleanup(
    lifecycle_env, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Background task exceptions do not bypass processor.close() or storage cleanup (BUG-01 regression)."""
    created_processors: list[_LifecycleProcessor] = []

    def make_processor(ctx):
        proc = _LifecycleProcessor(ctx)
        created_processors.append(proc)
        return proc

    monkeypatch.setattr(handler_module, "TranscriptionProcessor", make_processor)

    # Inject an unhandled exception into partial emission loop
    async def failing_partial_loop(*args, **kwargs):
        await asyncio.sleep(0.01)
        raise RuntimeError("Simulated background engine crash")

    monkeypatch.setattr(handler_module, "_partial_emission_loop", failing_partial_loop)

    ws = _LifecycleWebSocket([
        _make_control_frame("start", silence_timeout=30.0),
        _make_audio_frame(0, np.ones(500, dtype=np.int16)),
    ])

    task = asyncio.create_task(handler_module.websocket_handler(ws))

    await _wait_until(lambda: bool(lifecycle_env.tracked_buffers))
    buf = lifecycle_env.tracked_buffers[0]
    await buf.first_append_event.wait()

    path = buf.observed_backing_path
    assert path is not None
    assert os.path.exists(path)

    ws.queue_message(WebSocketDisconnect(code=1000))
    await task

    assert len(created_processors) == 1
    processor = created_processors[0]
    # Processor lease is guaranteed closed and backing storage cleaned even though background task failed
    assert processor.closed is True
    assert lifecycle_env.manager.active_count == 0
    assert not os.path.exists(path)
    assert processor.context.audio_buffer._file is None


@pytest.mark.asyncio
async def test_partial_loop_skips_reading_in_finalizing_state() -> None:
    """_partial_emission_loop does not read buffer while in FINALIZING state (BUG-05 rejection)."""
    context = SessionContext()
    context.state_machine.transition_to(SessionState.STARTED)
    context.audio_buffer.append(0, np.ones(160, dtype=np.int16))

    processor = _LifecycleProcessor(context)
    sender = MagicMock()

    # Move state to FINALIZING
    context.state_machine.transition_to(SessionState.FINALIZING)
    assert not context.state_machine.is_accepting_audio()

    # Run partial loop briefly
    loop_task = asyncio.create_task(
        handler_module._partial_emission_loop(sender, context, processor, min_interval=0.01)
    )
    await asyncio.sleep(0.03)

    # Transition to CLOSED to end loop
    context.state_machine.transition_to(SessionState.CLOSED)
    await loop_task

    # Partial transcription was NEVER invoked while in FINALIZING
    assert processor.transcribe_partial_calls == 0
    context.audio_buffer.close()


@pytest.mark.asyncio
async def test_inflight_partial_synchronous_tail_snapshot_safe_across_buffer_close() -> None:
    """Synchronous tail snapshot read extracts detached numpy array; closing buffer immediately does not invalidate memory copy."""
    context = SessionContext()
    context.state_machine.transition_to(SessionState.STARTED)
    context.audio_buffer.append(0, np.ones(16000, dtype=np.int16))

    # Synchronous tail read creates an independent in-memory numpy array
    tail = context.audio_buffer.get_audio_tail_float32(16000)
    assert len(tail) == 16000

    # Buffer closes immediately while model would be running
    context.audio_buffer.close()
    assert context.audio_buffer._file is None

    # Model inference uses the existing independent copy without error
    model_output = np.mean(tail)
    assert model_output == pytest.approx(1.0 / 32768.0, rel=1e-4)


@pytest.mark.asyncio
async def test_inflight_partial_processor_await_probe_with_concurrent_buffer_close(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """TranscriptionProcessor.transcribe_partial maintains memory stability when buffer closes while awaiting model thread."""
    import transcription.processor as processor_module
    from transcription.processor import TranscriptionProcessor

    inference_started = threading.Event()
    buffer_closed_event = threading.Event()

    def mock_transcribe(audio, hotwords=None, options=None):
        inference_started.set()
        buffer_closed_event.wait(timeout=2.0)
        return TranscribeResult(text="probe transcript", confidence=0.9, last_speech_end=1.0)

    mock_session = MagicMock()
    mock_session.transcribe = mock_transcribe
    mock_lease = SimpleNamespace(session=mock_session, close=MagicMock())
    mock_runtime = SimpleNamespace(
        status=lambda: SimpleNamespace(kind="ready"),
        open_session=lambda sid: mock_lease,
    )
    monkeypatch.setattr(processor_module, "get_model_runtime", lambda: mock_runtime)

    context = SessionContext(speculative_partials=True)
    context.state_machine.transition_to(SessionState.STARTED)
    context.audio_buffer.append(0, np.ones(16000, dtype=np.int16))

    processor = TranscriptionProcessor(context)
    task = asyncio.create_task(processor.transcribe_partial())

    # Wait until model thread begins executing
    await _wait_until(inference_started.is_set)

    # Concurrently close the audio buffer while inference is in flight
    context.audio_buffer.close()
    assert context.audio_buffer._file is None
    buffer_closed_event.set()

    result = await task
    assert result is not None
    assert result.text == "probe transcript"
    assert result.confidence == 0.9

    processor.close()
    assert mock_lease.close.called


def test_session_manager_remove_session_defensively_closes_audio_buffer() -> None:
    """SessionManager.remove_session defensively ensures buffer is closed and unlinked."""
    manager = SessionManager(max_sessions=2)
    context = manager.create_session()
    # Replace with tracked buffer with small resident cap
    context.audio_buffer.close()
    tracked_buf = TrackedAudioBuffer(_max_resident_bytes=128)
    context.audio_buffer = tracked_buf

    context.audio_buffer.append(0, np.ones(500, dtype=np.int16))
    path = tracked_buf.observed_backing_path
    assert path is not None
    assert os.path.exists(path)

    manager.remove_session(context.session_id)
    assert manager.active_count == 0
    assert context.audio_buffer.sample_count == 0
    assert context.audio_buffer._file is None
    assert context.audio_buffer._closed is True
    assert not os.path.exists(path)


@pytest.mark.asyncio
@pytest.mark.parametrize("raise_vram", [False, True])
async def test_handler_blocked_partial_emits_no_frames_after_terminal(
    lifecycle_env, monkeypatch: pytest.MonkeyPatch, raise_vram
) -> None:
    """B3 regression: Blocked partial awaiting inference emits nothing after terminal final or during finalization."""
    created_processors: list[_LifecycleProcessor] = []

    def make_processor(ctx):
        proc = _LifecycleProcessor(ctx)
        proc._wait_partial_gate = True
        proc.partial_result_text = "stale post-terminal partial"
        proc.raise_vram_in_partial = raise_vram
        created_processors.append(proc)
        return proc

    monkeypatch.setattr(handler_module, "TranscriptionProcessor", make_processor)

    original_send_final = handler_module.FrameSender.send_final

    async def hooked_send_final(self, *args, **kwargs):
        res = await original_send_final(self, *args, **kwargs)
        # B3 reproduction: terminal final has been sent, now release blocked partial
        if created_processors:
            created_processors[0].partial_gate.set()
        await asyncio.sleep(0.01)
        return res

    monkeypatch.setattr(handler_module.FrameSender, "send_final", hooked_send_final)

    ws = _LifecycleWebSocket([
        _make_control_frame("start", silence_timeout=30.0, speculative_partials=True),
        _make_audio_frame(0, np.ones(500, dtype=np.int16)),
    ])

    task = asyncio.create_task(handler_module.websocket_handler(ws))

    # Wait until processor is created and partial loop has started transcribe_partial
    try:
        await _wait_until(lambda: bool(created_processors))
        processor = created_processors[0]
        await asyncio.wait_for(processor.in_partial_event.wait(), timeout=2.0)

        # Partial inference is now blocked on partial_gate.
        # Client sends stop frame to trigger finalization.
        ws.queue_message(_make_control_frame("stop"))
        await asyncio.wait_for(task, timeout=2.0)
    finally:
        task.cancel()
        await asyncio.gather(task, return_exceptions=True)

    # Parse sent messages in emission order
    frames = [json.loads(m) for m in ws.sent_messages if isinstance(m, str)]
    frame_types = [f.get("type") for f in frames]

    assert "final" in frame_types
    final_index = frame_types.index("final")

    # Invariant: No partial, warning, or status frame may appear after terminal final or during finalization
    frames_after_final = frames[final_index + 1:]
    disallowed_after_final = [
        f for f in frames_after_final
        if f.get("type") in ("partial", "warning", "status")
    ]
    assert disallowed_after_final == [], f"Unexpected frames emitted after final: {disallowed_after_final}"
    assert any(f.get("type") == "closing" for f in frames_after_final)


@pytest.mark.asyncio
@pytest.mark.parametrize("invalid_kind", ["audio", "control"])
async def test_handler_invalid_audio_parse_error_fatal_closes_and_cleans_resources(
    lifecycle_env, monkeypatch: pytest.MonkeyPatch, invalid_kind
) -> None:
    """B4 regression: ParseError in _handle_audio_frame sends fatal error, closes socket, accepts no later frames, emits no false final, and cleans all resources."""
    created_processors: list[_LifecycleProcessor] = []

    def make_processor(ctx):
        proc = _LifecycleProcessor(ctx)
        proc._wait_partial_gate = True
        proc.partial_result_text = "stale partial after fatal error"
        created_processors.append(proc)
        return proc

    monkeypatch.setattr(handler_module, "TranscriptionProcessor", make_processor)
    original_send_error = handler_module.FrameSender.send_error

    async def release_partial_during_error(sender, code, message):
        await original_send_error(sender, code, message)
        created_processors[0].partial_gate.set()
        await asyncio.sleep(0)

    monkeypatch.setattr(handler_module.FrameSender, "send_error", release_partial_during_error)

    valid_samples = np.ones(500, dtype=np.int16)
    invalid_bytes = b"bad-magic-too-short"
    extra_samples = np.ones(500, dtype=np.int16)

    ws = _LifecycleWebSocket([
        _make_control_frame("start", silence_timeout=30.0),
        _make_audio_frame(0, valid_samples),
    ])

    task = asyncio.create_task(handler_module.websocket_handler(ws))

    await _wait_until(lambda: bool(lifecycle_env.tracked_buffers))
    buf = lifecycle_env.tracked_buffers[0]
    await buf.first_append_event.wait()

    path = buf.observed_backing_path
    assert path is not None
    assert os.path.exists(path)
    assert len(created_processors) == 1
    processor = created_processors[0]
    await processor.in_partial_event.wait()

    # Queue invalid audio frame, followed by subsequent valid audio and stop
    later_sequences = []
    original_append = buf.append

    def track_later_audio(sequence, samples):
        later_sequences.append(sequence)
        original_append(sequence, samples)

    monkeypatch.setattr(buf, "append", track_later_audio)
    ws.queue_message({"type": "websocket.receive", "bytes": invalid_bytes} if invalid_kind == "audio"
                     else {"type": "websocket.receive", "text": "{invalid-json"})
    ws.queue_message(_make_audio_frame(2, extra_samples))
    ws.queue_message(_make_control_frame("stop"))

    # Handler must exit promptly due to fatal error
    await asyncio.wait_for(task, timeout=2.0)

    # Fatal error sent to client
    frames = [json.loads(m) for m in ws.sent_messages if isinstance(m, str)]
    error_frames = [f for f in frames if f.get("type") == "error"]
    assert len(error_frames) == 1
    assert error_frames[0].get("code") == f"invalid_{'audio' if invalid_kind == 'audio' else 'ctrl'}"
    error_index = frames.index(error_frames[0])
    assert frames[error_index + 1:] == []
    assert later_sequences == []

    # WebSocket was closed
    assert ws.closed is True

    # No false final emitted
    final_frames = [f for f in frames if f.get("type") == "final"]
    assert final_frames == [], f"Unexpected final frames after fatal error: {final_frames}"

    # Processor lease was released
    assert processor.closed is True

    # Session removed from manager
    assert lifecycle_env.manager.active_count == 0

    # Backing storage cleanly unlinked
    assert not os.path.exists(path)
    assert processor.context.state_machine.state == SessionState.CLOSED


@pytest.mark.asyncio
async def test_partial_loop_wakes_promptly_on_audio_event_for_final_only_sessions() -> None:
    """Final-only sessions wake on new audio frames instead of sleeping a full interval."""
    context = SessionContext(speculative_partials=False)
    context.state_machine.transition_to(SessionState.STARTED)
    context.state_machine.transition_to(SessionState.STREAMING)
    ws = _LifecycleWebSocket()
    sender = handler_module.FrameSender(ws, context.session_id)
    processor = _LifecycleProcessor(context)
    second_call = asyncio.Event()
    original_partial = processor.transcribe_partial

    async def observed_partial():
        result = await original_partial()
        if processor.transcribe_partial_calls >= 2:
            second_call.set()
        return result

    processor.transcribe_partial = observed_partial  # type: ignore[method-assign]
    # Use a long min_interval so a plain sleep would time out below.
    loop_task = asyncio.create_task(
        handler_module._partial_emission_loop(sender, context, processor, min_interval=5.0)
    )
    try:
        await asyncio.wait_for(processor.in_partial_event.wait(), timeout=1.0)
        await asyncio.sleep(0.05)
        context.audio_event.set()
        await asyncio.wait_for(second_call.wait(), timeout=0.5)
        assert processor.transcribe_partial_calls >= 2
    finally:
        loop_task.cancel()
        await asyncio.gather(loop_task, return_exceptions=True)
        context.audio_buffer.close()
