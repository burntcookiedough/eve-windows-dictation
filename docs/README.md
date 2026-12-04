# Eve documentation

Eve is a local Windows push-to-talk dictation assistant built with Electron and Faster-Whisper. The current published pre-release is [v0.9.0-beta.5](releases/eve-v0.9.0-beta.5-release-notes.md). The previous pre-release was [v0.9.0-beta.4](releases/eve-v0.9.0-beta.4-release-notes.md).

## Start here

- [Windows development and building](development/building.md): Build, package, and verify the app on Windows.
- [Project roadmap](project/roadmap.md): Shipped CPU default, optional GPU pack, and milestones.
- [Speech-model selection](speech-model-selection.md): Curated Faster-Whisper model choices and download behavior.
- [Installer dependencies](installer-dependencies.md): Standalone Python runtime, CTranslate2, and optional NVIDIA pack dependencies.
- [Protocol](protocol.md): Local WebSocket client-server transcription protocol.

## Architecture and runtime

- [Application identity ADR (ADR-001)](architecture/adr-001-eve-application-identity-migration.md): Fresh-profile separation and Murmur compatibility architecture.
- [Lean runtime architecture](architecture/eve-lean-runtime-architecture.md): CPU base distribution and modular GPU acceleration model.
- [Lean runtime release plan](architecture/eve-lean-runtime-release-plan.md): Packaging controls, size accounting, and verification gates.
- [GPU pack provenance](architecture/eve-gpu-pack-provenance.md): Provenance and SHA-256 verification of optional NVIDIA runtime DLLs.
- [GPU pack lifecycle](architecture/eve-gpu-pack-lifecycle.md): Resume, ownership, disk-space, Repair/Remove, and retention policy.
- [CPU first-run decision](architecture/eve-cpu-first-run-decision.md): Architectural decision for CPU-first dictation on Windows.
- [CPU dictation benchmark](architecture/eve-cpu-dictation-benchmark.md): Historical measurements supporting the first-run decision.
- [Milestone B4 validation baseline](architecture/eve-b4-validation-baseline.md): Alpha validation status ($n = 0$ physical candidate evidence) and historical replay comparison.
- [Milestone B4 timing definitions](architecture/eve-b4-timing-definitions.md): Monotonic timing boundaries, privacy guarantees, and safe stage measurement.

## Development and releases

- [Agent workflow](development/agent-workflow.md): Branching, testing, and verification procedures for contributors and agents.
- [Release gates](development/release-gates.md): Tiered acceptance gates for beta, RC, and stable releases.
- [Alpha quality gates and B4 runbook](development/alpha-quality-gates.md): Detailed B4 physical-gate definitions (G1–G10) and verification procedures A–E.
- [Microphone validation protocol](development/microphone-validation-protocol.md): Consented physical microphone testing procedure, prompt cards, and offline scoring harness.
- [GPU lifecycle validation](development/gpu-pack-lifecycle-validation.md): Repeatable Windows source checks and exact-candidate acceptance exercises.
- [Release sizes](releases/release-sizes.md): Measured download and unpacked sizes per release, and the 5% growth review.
- [Beta.5 release plan](architecture/eve-beta5-release-plan.md) and [published release notes](releases/eve-v0.9.0-beta.5-release-notes.md) for the current Windows beta.
- [Beta.4 release plan](architecture/eve-beta4-release-plan.md) and [published release notes](releases/eve-v0.9.0-beta.4-release-notes.md) for the previous Windows beta.
- [Beta.3 release plan](architecture/eve-beta3-release-plan.md) and [published release notes](releases/eve-v0.9.0-beta.3-release-notes.md) for an earlier Windows beta.
- [Beta.2 release plan](architecture/eve-beta2-release-plan.md) and [published release notes](releases/eve-v0.9.0-beta.2-release-notes.md): Earlier published pre-release.
- [Beta.1 release plan](architecture/eve-beta1-release-plan.md) and [published release notes](releases/eve-v0.9.0-beta.1-release-notes.md): Earlier published pre-release.
- [v0.8.2-alpha.9 release notes](releases/eve-v0.8.2-alpha.9-release-notes.md): Earlier published pre-release.

## History and archive

- [Archive index](archive/README.md): Retained release gates (Gates 1–6), candidate records, and case studies.
- [Historical machine setup](windows-local-cuda-dictation.md): Machine-specific Murmur v0.6.3 CUDA verification setup.
- [Retired feature checklist](development/feature-status.md): Historical 2026-02-02 snapshot, outside the current backlog.
