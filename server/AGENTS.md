# Server guide

[Root guidance](../AGENTS.md) applies here. `src/` holds the FastAPI app, WebSocket sessions, audio buffers, model management, and transcription. `tests/` holds Python tests and synthetic fixtures.

## Invariants

- Keep HTTP liveness separate from engine readiness. Report typed model failures without exposing paths or credentials.
- Keep managed settings and cache paths compatible with Murmur. Preserve saved preferences when applying runtime overrides.
- Update [the protocol guide](../docs/protocol.md) when changing an app-to-server contract. Keep the release dependency closure within the root release boundaries.

## How to verify

From `server/` in Windows PowerShell, run `uv sync --python 3.11 --extra whisper --group dev --frozen`. Run the relevant focused pytest file, such as `uv run pytest tests/test_handler_lifecycle.py`.

## Known pitfalls

- A loopback test can wait forever if Uvicorn exits before reporting readiness. Bound startup and the exchange, and surface early serve-task failures (no test yet).
- The release probe route can be documented incorrectly. Use `/transcribe` for the Eve WebSocket upgrade and keep probe descriptions aligned with the route (no test yet).
- A model directory named `cuda-model` can trigger CPU fallback for missing weights. Classify native CUDA diagnostics into typed failures without matching model paths ([test_health_exposes_engine_error_code_for_model_load_failures](tests/test_cuda_load_policy.py)).
- A TLS fallback can mask a CUDA load failure on the cache retry. Use the same typed load path for both attempts ([test_health_exposes_engine_error_code_for_model_load_failures](tests/test_cuda_load_policy.py)).
- An empty final decode can report failure despite exhausting the tail. Check for remaining speech before enforcing a retry limit and finalize any committed prefix ([test_always_empty_final_terminates_after_the_last_pause](tests/test_incremental_commit.py)).
