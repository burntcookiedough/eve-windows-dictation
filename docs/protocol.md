# Live Voice Transcription Protocol v1

## Overview

This document defines a WebSocket-based protocol for live voice transcription. A client sends audio data and receives transcribed text in near real-time.

Each WebSocket connection represents a single transcription session. The session begins with a `start` control frame, accepts audio frames, delivers one final result on success, and ends with connection close. Partial frames carry Lab drafts or incomplete output after an inference failure.

## Transport

WebSocket (RFC 6455) over TCP. TLS recommended for production.

## Frame Categories

| Category | WebSocket Type | Direction | Purpose |
|----------|----------------|-----------|---------|
| Audio | Binary | Client → Server | Raw audio data |
| Control | Text (JSON) | Bidirectional | Session management |
| Text | Text (JSON) | Server → Client | Transcription results |

---

## Audio Frames

Binary frames containing a fixed header followed by raw PCM audio data.

### Wire Format

```
┌──────────────────┬──────────────────┬───────────┬─────────────────┐
│ Sequence (2B)    │ Sample Count (2B)│ Flags (1B)│ PCM Data (var)  │
└──────────────────┴──────────────────┴───────────┴─────────────────┘
```

| Field | Type | Description |
|-------|------|-------------|
| Sequence | uint16, big-endian | Frame sequence number, wraps at 65535 |
| Sample Count | uint16, big-endian | Number of audio samples in this frame |
| Flags | uint8 | Reserved, must be `0x00` |
| PCM Data | bytes | Raw audio samples |

### Audio Format

- Sample rate: 16000 Hz
- Bit depth: 16-bit signed
- Channels: Mono
- Byte order: Little-endian

### Client Behavior

Send audio frames continuously after receiving `ready` control frame. Typical frame interval is 100-200ms. Sequence numbers should increment by 1 per frame, starting at 0.

### Server Behavior

Process audio frames in sequence order. Sequence gaps indicate dropped frames (log for debugging, do not error). If audio frames are received before `start`, respond with `error` control frame and close connection.

### Size Validation

The PCM data length must exactly equal `sample_count × 2` bytes (16-bit = 2 bytes per sample). Any mismatch is an `invalid_audio` error.

---

## Control Frames

JSON-encoded text frames for session management.

All control frames have:
- `frame`: always `"control"`
- `type`: the specific control frame type

### Extensibility

- Unknown `type` values: ignore silently (log warning), do not affect session
- Unknown fields: ignore silently (log warning), do not affect processing
- Invalid JSON: server responds with `error` (code `invalid_ctrl`), closes connection

### start (Client → Server)

Initiates a transcription session.

```json
{
  "frame": "control",
  "type": "start",
  "silence_timeout": 5,
  "hotwords": "Kubernetes, Svelte, IPC"
}
```

| Field | Type | Required | Description |
|-------|------|----------|-------------|
| `frame` | string | yes | `"control"` |
| `type` | string | yes | `"start"` |
| `trace_id` | string | no | Optional correlation token (1–64 chars `[a-zA-Z0-9_.-]`); see [Optional test timing diagnostics](#optional-test-timing-diagnostics) |
| `silence_timeout` | number | yes | Finite positive number of seconds of silence before auto-stop |
| `speculative_partials` | boolean | no | Defaults to false. The developer Lab sends true to receive live drafts below the long dictation threshold. |
| `hotwords` | string | no | Comma-separated hint phrases to bias recognition toward custom terms |

**Server behavior:**
- Valid: respond with `ready`, begin accepting audio frames
- Already received `start` this session: ignore silently
- Missing/invalid fields: respond with `error` (code `invalid_start`), close connection

Long dictation stops after 10 minutes of silence. Toggle Quick uses the
configured silence timeout and defaults to 15 seconds.

Omitting `speculative_partials` now selects final-only dictation, including
hold-to-talk Quick, toggle Quick, and Long. The server processes incoming PCM
with a streaming voice detector to time auto-stop and find recording-time pauses
for incremental commits. A pause seal also checks frame RMS within 200 ms of
the cut against a noise floor measured before that pause. If Silero fails, the
session estimates its noise floor from recent 32 ms RMS windows classified as
background, limits how quickly the floor can rise, and caps the activity
threshold between 0.001 and 0.12. With that fallback,
commits use forced boundaries with overlap. The regular dictation final decodes
any nonempty uncommitted tail. Whisper can end a decode at a sentence pause
although speech follows, so a tail that holds a pause in speech activity
(Silero, or its energy fallback) decodes with timestamps. When a decode ends
before speech that follows a pause, a commit leaves that speech in the tail and
a final that decodes its tail in one pass decodes it. A final tail long enough
to need several chunks does not yet get this check.

### stop (Client → Server)

Explicitly ends the session.

```json
{
  "frame": "control",
  "type": "stop"
}
```

| Field | Type | Required | Description |
|-------|------|----------|-------------|
| `frame` | string | yes | `"control"` |
| `type` | string | yes | `"stop"` |

**Server behavior:**
1. Finalize any pending transcription
2. On successful inference, send exactly one `final` text frame (may be empty when no speech was recognized); on failure, use the incomplete-recovery sequence below
3. Send `closing` control frame with reason `"stop_received"`
4. Close WebSocket connection

### ready (Server → Client)

Confirms session started. Server is now accepting audio.

```json
{
  "frame": "control",
  "type": "ready"
}
```

| Field | Type | Description |
|-------|------|-------------|
| `frame` | string | `"control"` |
| `type` | string | `"ready"` |

**Client behavior:** Begin sending audio frames.

### error (Server → Client)

Fatal error. Connection will close immediately after.

```json
{
  "frame": "control",
  "type": "error",
  "code": "no_start",
  "message": "Audio received before start"
}
```

| Field | Type | Description |
|-------|------|-------------|
| `frame` | string | `"control"` |
| `type` | string | `"error"` |
| `code` | string | Machine-readable error code |
| `message` | string | Human-readable description |

#### Error Codes

| Code | Meaning |
|------|---------|
| `no_start` | Audio frame received before `start` |
| `invalid_start` | `start` frame malformed or missing required fields |
| `invalid_audio` | Audio frame malformed (bad header, wrong size) |
| `invalid_ctrl` | Control frame is not valid JSON |
| `start_timeout` | Client did not send `start` within allowed time after connecting |
| `rate_limit` | Too many connections or requests |
| `internal` | Server-side error |

**Client behavior:** Log the error. Connection will close.

### warning (Server → Client)

Non-fatal warning. Session continues and connection remains open.

```json
{
  "frame": "control",
  "type": "warning",
  "code": "vram_exhausted",
  "message": "GPU VRAM exhausted during transcription; using last successful result."
}
```

| Field | Type | Description |
|-------|------|-------------|
| `frame` | string | `"control"` |
| `type` | string | `"warning"` |
| `code` | string | Machine-readable warning code |
| `message` | string | Human-readable warning message |

#### Warning Codes

| Code | Meaning |
|------|---------|
| `vram_exhausted` | GPU VRAM exhausted during transcription; server falls back to last successful text |

**Client behavior:** Surface warning to user and continue sending audio normally.

### status (Server → Client)

Non-terminal progress/status update. Clients that do not understand a status value may ignore it.

```json
{
  "frame": "control",
  "type": "status",
  "status": "long_dictation_processing",
  "message": "Processing chunk 2/3",
  "chunk_index": 2,
  "chunk_total": 3,
  "audio_duration": 62.8
}
```

| Field | Type | Description |
|-------|------|-------------|
| `frame` | string | `"control"` |
| `type` | string | `"status"` |
| `status` | string | Machine-readable status |
| `message` | string | Optional human-readable status |
| `chunk_index` | number | Optional 1-based chunk number |
| `chunk_total` | number | Optional total chunk count |
| `audio_duration` | number | Optional current/full audio duration in seconds |

#### Status Values

| Status | Meaning |
|--------|---------|
| `long_dictation_started` | Buffered audio crossed the server's long-dictation threshold and final transcription will use long mode |
| `long_dictation_processing` | Final long-dictation transcription is processing a specific chunk. With incremental commit (default), audio is transcribed while recording and the final decodes only the remaining tail, so this status appears only when that tail itself needs several chunks |

**Client behavior:** Surface mode/progress without treating it as terminal text.

### closing (Server → Client)

Server is about to close the connection. Sent after the terminal `final` text frame on success, or after a finalization `error` on failure.

```json
{
  "frame": "control",
  "type": "closing",
  "reason": "silence_timeout"
}
```

| Field | Type | Description |
|-------|------|-------------|
| `frame` | string | `"control"` |
| `type` | string | `"closing"` |
| `reason` | string | Why the session is ending |

#### Closing Reasons

| Reason | Meaning |
|--------|---------|
| `stop_received` | Client sent `stop` |
| `silence_timeout` | No speech detected for configured duration |

**Client behavior:** Prepare for connection close. No further frames will arrive.

---

## Text Frames

JSON-encoded text frames containing transcription results.

All text frames have:
- `frame`: always `"text"`
- `type`: either `"partial"` or `"final"`

### Extensibility

- Unknown `type` values: ignore silently (log warning)
- Unknown fields: ignore silently (log warning)
- Invalid JSON received by client: client implementation concern, not defined by protocol

### partial (Server → Client)

Interim Lab draft that may change, or an incomplete recovery result before a
terminal error.

```json
{
  "frame": "text",
  "type": "partial",
  "text": "hello how are",
  "confidence": 0.72,
  "transcription_time": 0.142,
  "audio_duration": 2.5
}
```

| Field | Type | Description |
|-------|------|-------------|
| `frame` | string | `"text"` |
| `type` | string | `"partial"` |
| `text` | string | Current transcription hypothesis |
| `confidence` | number | Confidence score, 0.0 to 1.0 |
| `transcription_time` | number | Time in seconds for transcription processing (see below) |
| `audio_duration` | number | Duration in seconds of the audio transcribed |

**`transcription_time` includes:** reading audio from buffer, converting to float32, and model inference. **Does not include:** network latency, audio capture, or any post-processing.

**Client behavior:** Replace any previously displayed partial text with this text. Do not persist.

**Note:** Empty `text` values may occur (e.g., server reconsidered a noise as non-speech).

### final (Server → Client)

Committed transcription result. Will not change.

```json
{
  "frame": "text",
  "type": "final",
  "text": "hello how are you",
  "confidence": 0.94,
  "transcription_time": 0.156,
  "audio_duration": 3.2
}
```

| Field | Type | Description |
|-------|------|-------------|
| `frame` | string | `"text"` |
| `type` | string | `"final"` |
| `text` | string | Finalized transcription (may be empty when no speech was recognized) |
| `confidence` | number | Confidence score, 0.0 to 1.0 |
| `transcription_time` | number | Time in seconds for transcription processing (see below) |
| `audio_duration` | number | Duration in seconds of the audio transcribed |

**`transcription_time` includes:** reading audio from buffer, converting to float32, and model inference. **Does not include:** network latency, audio capture, or any post-processing.

**Client behavior:** Treat this as terminal session text. Clear partial buffer.

**Note:** Empty `final` frames can be sent when silence/no-speech is detected.

### Emission Rules

1. A `final` frame is emitted on normal session termination (client `stop`, silence timeout).
2. Once a `final` is sent, no further `partial` frames are sent for that session.
3. Successful finalization follows: one terminal `final` → `closing` → connection close. Lab can receive draft `partial` frames before the final.

#### Incomplete inference recovery

When inference fails, completed segments from that call, sealed commits, and
completed long-dictation chunks remain available as **incomplete** text. A failed primary
chunk stops further chunk inference; it is not silently skipped. An optional
low-confidence retry that runs out of GPU memory retains its completed first
pass. Other retry failures retain that first pass and report incomplete output.
Recognized CUDA OOM uses the internal `VramExhaustedError`; other native errors
retain their original exception as the cause of `IncompleteTranscriptionError`.

Failed finalization sends an optional replacement `partial` containing available
text, then `error` (`code: "internal"`, explicitly describing incomplete text),
then `closing` and connection close. It emits **no successful `final`**. Recovery
does not substitute a prior chunk's result at a new audio offset. Successful
silence emits an empty final rather than substituting an earlier partial.
The frame shapes and existing error/closing codes are unchanged.

Clients must retain failure provenance across `closing` and socket closure.
Recovered text is for explicit review/recovery, not normal automatic paste or
successful History insertion. The desktop client commits only an explicit
successful `final`, once per session. An error, unexpected disconnect, or
`closing` without a final stays failed; none synthesizes a successful final.
Late text/status/warning frames cannot change an already-terminal outcome.
Recovered partial text remains available in memory for review until the next
recording; it is not automatically pasted or stored as successful History.
Packaged insertion and physical microphone behavior still need product testing.

Before a user-requested stop reaches the server, the desktop drains capture:
the worklet stops producing PCM and sends an ordered marker after queued audio.
The renderer forwards that audio before acknowledging the same capture session
to main. Main accepts audio only for the active session, including its drain,
then sends WebSocket `stop`. A missing marker (1 second) or acknowledgement
(2 seconds) aborts with an explicit incomplete/error outcome. Stale session
audio, stop commands and acknowledgements cannot affect the next recording.
These session identifiers are internal IPC metadata; the WebSocket audio and
control frame formats are unchanged. Server-initiated terminal frames force
capture teardown rather than requesting another successful stop.

Server frame writes and socket-close attempts have a five-second deadline so
transport backpressure cannot indefinitely pin finalization or teardown. Fatal
audio/control errors release buffered audio before awaiting network output;
shared teardown also closes it defensively. A timed-out close attempt releases
the session's resources without claiming that the peer received a terminal
frame or that the underlying network transport has closed successfully.

Chunk deduplication uses matching text and absolute audio times. Decodes of
chunks that share audio request word timings so a boundary segment can preserve
new speech while trimming a repeated prefix. Each trimmed word must lie in the
shared audio and match a distinct word in order at the same time in the
previous decode. Text with ambiguous timing and repetitions at different
times remain intact.

Cancellation of the async inference await does not stop native executor work.
Processor teardown retains the generation lease through actual completion (or
cancellation before execution) of every submitted job; it rejects later work.

---

## Desktop clipboard restoration

When clipboard restoration is enabled, the desktop client retains detached
payloads for formats exposed by Electron's clipboard API, including rich text,
images and raw file-list formats. Rich and multi-item baselines are restored in
one atomic write. An unreadable baseline aborts the paste before replacing it;
when restoration is disabled, old payloads are not read for preservation.
On hosted Windows, the baseline read rejects when the clipboard holds no format
at all, as in a fresh session where nothing was copied. When the paste
helper's lock-free `CountClipboardFormats` reports 0, Eve treats that baseline
as empty and restores it by clearing. A failed count is unknown, not 0. A
clipboard with formats that cannot be read still aborts the paste.

Chromium tries to open a clipboard that another app holds for about 25 ms.
After that, a read comes back with the standard formats listed but their data
empty, and a write is dropped. Neither raises an error. Eve treats such a read
as blocked. A read that lists no format while the paste helper's lock-free
format count is not exactly 0 is also blocked, because custom formats are
listed only under the lock. Eve reads again up to 4 times, 25 ms apart, within
the caller's deadline. These retries only read. They cover the baseline read,
the read-back after Eve's write, the ownership and authorization checks, and
the restore's content read. A read that stays blocked fails. Data that really
is empty (an empty string, a zero-length format, or a delayed render whose
owner fails) reads the same as a held clipboard, so it fails too. A failed
baseline read aborts the paste before any write, and nothing is cleared. This
case is rare and loses nothing: the dictation stays in History.

Eve samples the sequence just before its write in both paste modes. When the
sequence has not moved since then, the write was dropped and Eve writes again,
up to 4 times. Just before each retry it reads the sequence again and never
writes once it has moved, so a copy made during the wait wins. About 1-2 ms
remain between that check and the write. Electron offers no compare-and-swap,
so that gap is accepted.

Eve restores the user's clipboard only with positive proof that the clipboard
still holds exactly Eve's own write. The read-back proves ownership only when
it finds the dictation's text as plain text alone, with no other format, and
the sequence read just before and just after it is unchanged. The restore must
then read content that matches it, after all waits. When the post-write
sequence is known, the restore also reads the sequence again after that content
read. It restores only if this read answers and still matches, so a copy made
during or after the content read is never replaced. If this read fails, the
restore is skipped and logged, leaving the dictation on the clipboard and in
History. A read-back that fails,
for any reason, schedules no restore: the dictation stays on the clipboard,
and Eve logs that the restore was skipped. A restore whose content read stays
blocked also leaves the clipboard alone. The next dictation keeps a pending
restore's baseline only when the clipboard still matches that pending
dictation. Otherwise the pending restore is discarded and the clipboard Eve
finds becomes the new baseline.

The read-back compares text with CRLF and LF line breaks treated as equal, so
another app that rewrites spoken line breaks does not stop the paste. The
post-write sequence is sampled after the read-back, so it includes such a
rewrite.

Eve samples the Windows clipboard sequence on both sides of the baseline read
and skips the write if the sequence changed or is unavailable. A baseline
sequence of 0 is valid, because Windows reports 0 until the session's first
clipboard write. The sequence read after Eve's write must be nonzero. That read
waits up to 1.5 seconds and gives up 1.5 seconds before the delivery deadline,
without a retry. If it is unavailable, Eve skips the paste. When restoration is
enabled, Eve then schedules a restore of the baseline, which the content checks
below can still prevent, and reports that the paste was skipped.
Otherwise it reports a copy when read-back confirms the dictation.

A successful dictation write can still be restored after cancellation or
foreground refusal. When the post-write sequence was known, the delayed restore
reads the sequence again, retrying once within its 1-second read window if that
read is unavailable, and then reads the clipboard content with its own
1-second budget. It requires matching text, formats, and payload hashes, and a
matching sequence after the content read, as described above. When the
post-write sequence was never known, the content signature is the only guard.
It can replace a user copy only when that copy is identical to the dictation in
every format, and History also holds that text. Refusing to restore instead
would leave the dictation over the user's clipboard.
Electron does not provide a compare-and-swap for the final check and write.

The paste goes only to the window that was foreground at the hotkey keydown,
and lands whenever that window is still foreground before the delivery
deadline. Eve brings that window back to the foreground only within 3 seconds
of the final, and only while the window that was foreground at stop still is.
The native paste checks both rules when it would activate the window, and again
after restoring a minimized window. Otherwise Eve neither activates the window
nor pastes, keeps the dictation in History, and reports "Saved to History, not
pasted", or "Copied, not pasted" when the delivery leaves the text copied.

Windows drops input sent to a window of a higher integrity level (UIPI), such
as an app run as administrator, and the send can still report success. Before
any activation, the native paste compares the keydown window's process
integrity level with its own. A higher level aborts the paste with code 23 and
no keys sent. Eve then reports "Admin app: copied, not pasted" or "Admin app:
saved to History", with the same clipboard handling as a foreground refusal. A
level that cannot be read (SYSTEM, protected or another user's process) aborts
with code 25 and is reported as not pasted, without the admin label. When
`SendInput` inserts no keys, the paste aborts with code 24 and is reported as
not pasted. A partial batch stays a delivery
failure, because some keys may have reached the window.
Native format round trips and actual editor insertion still require isolated
Windows product validation. Clipboard contents are retained only in memory.

Partial and final transcription failures log their stage and session identifier,
without raw exception messages or traceback chains that may contain dictated
text. Recovered text remains available through the incomplete-result protocol.

## Session Lifecycle

```
Client                                   Server
   │                                        │
   │────────── WebSocket Connect ──────────►│
   │                                        │
   │──── control:start ────────────────────►│
   │◄──────────────────── control:ready ────│
   │                                        │
   │──── [audio frame seq=0] ──────────────►│
   │──── [audio frame seq=1] ──────────────►│
   │──── [audio frame seq=2] ──────────────►│
   │                                        │
   │──── control:stop ─────────────────────►│
   │◄──────────────────────── text:final ───│
   │◄────────────────────── control:closing │
   │                                        │
   │◄────────── WebSocket Close ───────────►│
```

## Session End Conditions

A session ends when any of the following occur:

1. **Client sends `stop`** — Server finalizes, sends terminal `final` (possibly empty), sends `closing` with reason `stop_received`, closes connection.

2. **Silence timeout** — No speech detected for `silence_timeout` seconds. Server sends terminal `final` (possibly empty), sends `closing` with reason `silence_timeout`, closes connection.

3. **Client closes connection** — Server treats as implicit stop, cleans up resources.

4. **Fatal error** — Server sends `error` and closes without a successful `final`. A finalization failure uses the incomplete-recovery sequence above, including `closing`; earlier fatal protocol errors may close immediately.

5. **Non-fatal warning** — Server may send `warning` at any time during an active session. Session continues.

## HTTP `/health` Engine Status and GPU Fallback

`GET /health` (and `engine_status` in `GET`/`PATCH /settings`) reports model readiness under `engine`:

| Field | Type | Description |
|-------|------|-------------|
| `current` | string | Active engine ID (`"whisper"`) |
| `status` | string | `"loading"`, `"ready"`, or `"error"` |
| `message` | string | Optional bounded human-readable status or error message |
| `error_code` | string | Present when `status` is `"error"`: `"cuda_dll_missing"`, `"cuda_unavailable"`, `"authentication_failed"`, `"repository_unavailable"`, `"offline_cache_miss"`, `"provider_unreachable"`, `"model_load_failed"`, or `"preparation_failed"` |
| `pending` | object | Optional candidate preparation state; includes `error_code` when `pending.status` is `"error"` |

`cuda_dll_missing` is emitted only when a missing/unloadable CUDA runtime DLL (`cublas`, `cudart`, `cufft`, `cudnn`) is detected; other CUDA initialization failures use the generic `"cuda_unavailable"` code.

`model_load_failed` reports a non-CUDA initialization failure after a successful model download. In `/health`, `model_download` reports `phase: "error"` and `cached: true` for this failure.

When the desktop app launches a managed server with the optional GPU runtime, `ServerManager` watches for typed CUDA load errors (`"cuda_dll_missing"` or `"cuda_unavailable"`) and for a startup timeout (`"cuda_load_timeout"`). A single 180-second monotonic deadline covers PID publication, first health response, and initial model loading. This keeps the existing per-stage cold-start allowance as one shared budget. Packaged Python imports can exceed 30 seconds, and reading 1.6 GB of weights takes about 16 seconds at 100 MB/s before CUDA setup.

On 2026-12-03, three cold loads of the shipped `large-v3-turbo` model took 3.8 and 3.8 seconds at `float16` and 6.6 seconds at `int8_float16`, or 4.7–7.4 seconds including imports. The measurements used fresh unbuffered model copies and separate Python 3.11 processes on Windows build 26300 with an RTX 3060 Laptop GPU (6 GB), Ryzen 7 5800H, NVMe SSD, CTranslate2 4.6.3, and faster-whisper 1.2.1.

While the matching server reports `model_download.phase: "downloading"`, an increase in `downloaded_bytes` renews the deadline. Repeated counts, the first count, and unavailable health responses leave it running. A confirmed transition from `"downloading"` to `"loading"` grants one full load allowance. Initial and later health probes get their normal bounded response window around deadline expiration. Ready, a reported engine error, or a CPU runtime ends supervision, and download status can no longer extend an expired deadline.

On timeout, Eve stops the tracked GPU process directly. Before PID publication this requires the directly launched bundled Python process. After termination is confirmed, Eve releases the GPU pack lease and restarts once CPU-only for the current app session with `MURMUR_WHISPER_DEVICE=cpu` and `MURMUR_WHISPER_MODEL=small`. Typed CUDA load errors use the same fallback. Reported non-CUDA failures such as `"preparation_failed"` or `"offline_cache_miss"` stay errors. Eve preserves saved preferences, shows the `"GPU unavailable — running on CPU"` notice in `diagnostics.warnings` when CPU dictation is ready, and tries GPU again at the next app launch.

## HTTP `POST /models/remove-downloaded`

Removes the speech models Eve downloaded into the shared Hugging Face cache. Before downloading a built-in catalog repository whose `models--<org>--<name>` folder does not exist yet, Eve creates that folder itself (an exclusive create, so a folder another tool made first is never claimed) and records the repository and the folder's creation time in `downloaded-models.json` next to `MURMUR_SETTINGS_FILE`. Only folders that still match that record are removed. Models that were already cached, other tools' repositories, custom repositories, and recreated folders are kept, as is any Eve-owned folder that a loaded model uses, whether named by catalog ID or by a local path inside it. A server started without `MURMUR_SETTINGS_FILE` records and removes nothing.

The request has no body. The server returns `409` with a plain `detail` while a model is starting, preparing, or stopping. The response lists catalog model IDs:

| Field | Type | Description |
|-------|------|-------------|
| `removed` | string[] | Models whose folders were deleted |
| `kept_in_use` | string[] | Eve-owned models kept because a loaded generation still uses them |
| `failed` | string[] | Models whose folders could not be fully deleted, for example because files were locked; a later call retries them |
| `freed_bytes` | number | Bytes freed by the removed folders |

## Optional test timing diagnostics

With explicit `MURMUR_PERF_TRACE=1` opt-in, clients may supply start `trace_id`
(1-64 ASCII letters, digits, underscores, periods or hyphens). The server echoes
that token as final `perf.session_id`; without a token it generates a random ID.
This optional final object contains only fixed numeric/null timing fields in the
`python_perf_counter` domain and partial-task state. Ordinary frames omit these
fields, partial frames are unchanged, and existing clients may ignore them.
See [B4 timing definitions](architecture/eve-b4-timing-definitions.md) for exact
boundaries, clock separation, unavailable stages, and bounded opt-in logging.
No text/audio is included in timing diagnostics and no recording is started.
